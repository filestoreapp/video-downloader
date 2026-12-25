import { NextResponse } from "next/server";
import { runPscScrapeJob } from "@/lib/worker/psc-scrape";
import { runNewsScrapeJob } from "@/lib/worker/news-scrape";
import { createDraftPost, publishDraftPost, deleteDraftPost, updatePost, createCategory, announcePostBySlug, createQuiz, type WorkerCtx } from "@/lib/worker/digest-post";

/**
 * Backend worker for the current-affairs site, hosted on this Koyeb service.
 *
 * POST /api/worker
 *   Authorization: Bearer <WORKER_SECRET>
 *   { "job": "publish-due-posts" | "publish-quiz" | "psc-scrape"
 *     | "news-scrape" | "create-post" | "publish-post" | "delete-post"
 *     | "update-post" | "create-quiz" | "merge-categories" | "get-post",
 *     "slug"?: string, "dry_run"?: boolean,
 *     // create-post only: title, excerpt, content_html, category_slug, tags,
 *     //   psc_relevance (standalone posts only, never digests)
 *     // create-quiz only: title, slug, description, post_slug,
 *     //   category_slug, difficulty, time_limit_seconds, status,
 *     //   questions: [{question, options[], correct_index, explanation}]
 *   }
 *
 * Jobs replicate the site's own backend flows server-side (Supabase
 * service-role key bypasses RLS), so scheduled work no longer depends on
 * browser automation or Vercel serverless timeouts:
 *   - publish-due-posts: flip every due `scheduled` post to `published`
 *     (the daily district series) + Telegram announcement each.
 *   - publish-quiz: flip one draft quiz (mock test) to `published` by slug
 *     + Telegram announcement.
 *   - psc-scrape: scrape keralapsc.gov.in listings, insert new PSC
 *     updates, announce each on Telegram.
 *   - news-scrape: scrape Malayalam news portals for the daily digest
 *     (returns headlines JSON; nothing is written).
 *   - create-post: create a post as DRAFT (approval-gated daily digest).
 *     Idempotent on slug — an existing slug is returned untouched.
 *   - publish-post: publish a draft post by slug — generates the branded
 *     thumbnail, flips to published, announces on Telegram.
 *   - delete-post: delete a draft post by slug (rejected digests cleanup).
 *   - create-quiz: create a quiz with questions, optionally linked to a
 *     digest post via post_slug (quizzes.post_id). Idempotent on slug.
 *     Status draft|published; published quizzes appear in /quiz.
 *   - merge-categories: one-off duplicate-category cleanup (2026-11-15):
 *     rename "currentaffairs" to "Current Affairs"/"current-affairs" and
 *     merge "sports-and-awards" into "sports" (reassign posts + quizzes,
 *     delete the duplicate row). Fixed operations only; dry_run supported.
 *   - get-post: read one post by slug (all statuses) and return its row,
 *     including content_html. Read-only; used by maintenance jobs that
 *     must edit a post's body in place (e.g. title/heading translation).
 * After each job the worker asks the site to revalidate the affected
 * paths (its public pages are ISR-cached for 5 minutes).
 *
 * POST /api/worker/image (multipart: file, path, upsert)
 *   Image pipeline for the site's admin uploads: sharp WebP compression
 *   + upload to the GitHub images repo -> jsDelivr CDN URL. Keeps Vercel
 *   free of sharp and the GitHub API round-trip.
 *
 * Env (all server-side, never exposed):
 *   WORKER_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 *   TELEGRAM_BOT_TOKEN, TELEGRAM_CHANNEL_ID (default @Daily_CurrentAffairs_Malayalam),
 *   CA_SITE_URL, CA_REVALIDATE_URL, CA_REVALIDATE_SECRET,
 *   GITHUB_IMAGE_TOKEN (for /api/worker/image)
 */

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const WORKER_SECRET = process.env.WORKER_SECRET || "";
const SB_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TG_CHANNEL =
  process.env.TELEGRAM_CHANNEL_ID || "@Daily_CurrentAffairs_Malayalam";
const SITE_URL = (
  process.env.CA_SITE_URL || "https://www.psccurrentaffairs.online"
).replace(/\/+$/, "");
const REVALIDATE_URL = process.env.CA_REVALIDATE_URL || "";
const REVALIDATE_SECRET = process.env.CA_REVALIDATE_SECRET || "";

const CHANNEL_LINK = "https://t.me/Daily_CurrentAffairs_Malayalam";
const CHANNEL_FOOTER = `\n\n📢 Join our channel: ${CHANNEL_LINK}`;

/** Shared context for the digest-post jobs. */
function ctx(): WorkerCtx {
  return {
    sbUrl: SB_URL,
    sbKey: SB_KEY,
    tgToken: TG_TOKEN,
    tgChannel: TG_CHANNEL,
    siteUrl: SITE_URL,
    revalidateUrl: REVALIDATE_URL,
    revalidateSecret: REVALIDATE_SECRET,
  };
}

/** Escape text for Telegram's HTML parse mode (same as the site's esc()). */
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function authed(req: Request): boolean {
  if (!WORKER_SECRET) return false;
  const h = req.headers.get("authorization") || "";
  return h === `Bearer ${WORKER_SECRET}`;
}

function sbHeaders(): HeadersInit {
  return {
    apikey: SB_KEY,
    Authorization: `Bearer ${SB_KEY}`,
    "Content-Type": "application/json",
    Prefer: "return=representation",
  };
}

/** Supabase PostgREST call with the service-role key (bypasses RLS). */
async function sb(
  path: string,
  method: "GET" | "PATCH" | "DELETE" = "GET",
  body?: unknown
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const url = `${SB_URL}/rest/v1/${path}`;
  const res = await fetch(url, {
    method,
    headers: sbHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  return { ok: res.ok, status: res.status, data };
}

async function tgSend(
  endpoint: "sendMessage" | "sendPhoto",
  payload: Record<string, unknown>
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: TG_CHANNEL, parse_mode: "HTML", ...payload }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    return { ok: false, error: t.slice(0, 300) };
  }
  return { ok: true };
}

/** Announce a published blog post — byte-identical format to the site's postToTelegram. */
async function announcePost(post: {
  title: string;
  slug: string;
  excerpt: string | null;
  cover_image: string | null;
}) {
  const link = `${SITE_URL}/current-affairs/${post.slug}`;
  const caption =
    `📢 <b>${esc(post.title)}</b>\n\n${esc(post.excerpt ?? "")}\n\n🔗 ${link}${CHANNEL_FOOTER}`;
  if (post.cover_image) {
    const photo = await tgSend("sendPhoto", { photo: post.cover_image, caption });
    if (photo.ok) return photo;
    // Telegram could not fetch the cover image (e.g. "failed to get HTTP URL
    // content" for jsDelivr URLs, Dec 12-13) — fall back to text so the channel
    // still gets the post instead of a silent "(telegram FAILED)".
    console.error("Telegram sendPhoto failed, falling back to text:", photo.error);
    return tgSend("sendMessage", { text: caption });
  }
  return tgSend("sendMessage", { text: caption });
}

/** Announce a published mock test — byte-identical format to the site's postMockToTelegram. */
async function announceMock(mock: {
  title: string;
  slug: string;
  description: string | null;
  questionCount: number;
  durationMinutes: number | null;
  negativeMarking: number;
}) {
  const link = `${SITE_URL}/mock-tests/${mock.slug}`;
  const marking =
    mock.negativeMarking > 0
      ? `+1 for correct, −${mock.negativeMarking} for wrong`
      : "+1 for correct, no negative marking";
  const text =
    `📝 <b>New Mock Test: ${esc(mock.title)}</b>\n\n` +
    `${mock.description ? `${esc(mock.description)}\n\n` : ""}` +
    `❓ ${mock.questionCount} questions` +
    `${mock.durationMinutes ? ` · ⏱ ${mock.durationMinutes} minutes` : ""}\n` +
    `📊 ${marking}\n\n` +
    `Take it free and see your rank 👇\n🔗 ${link}${CHANNEL_FOOTER}`;
  return tgSend("sendMessage", { text });
}

/** Ask the site to revalidate ISR paths so flipped content is live instantly. */
async function revalidate(paths: string[]): Promise<boolean> {
  if (!REVALIDATE_URL || !REVALIDATE_SECRET) return false;
  try {
    const res = await fetch(REVALIDATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: REVALIDATE_SECRET, paths }),
      signal: AbortSignal.timeout(30000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

interface DuePost {
  id: string;
  title: string;
  slug: string;
  excerpt: string | null;
  cover_image: string | null;
}

async function jobPublishDuePosts(dryRun: boolean) {
  const now = new Date().toISOString();
  const q = new URLSearchParams({
    select: "id,title,slug,excerpt,cover_image",
    status: "eq.scheduled",
    published_at: `lte.${now}`,
    order: "published_at.asc",
  });
  const found = await sb(`posts?${q}`);
  if (!found.ok) throw new Error(`Supabase read failed (${found.status})`);
  const posts = found.data as DuePost[];
  const published: string[] = [];
  for (const p of posts) {
    if (!dryRun) {
      const upd = await sb(`posts?id=eq.${p.id}`, "PATCH", { status: "published" });
      if (!upd.ok) throw new Error(`Flip failed for ${p.slug} (${upd.status})`);
      const tg = await announcePost(p);
      published.push(`${p.slug}${tg.ok ? "" : " (telegram FAILED)"}`);
    } else {
      published.push(`${p.slug} (dry run)`);
    }
  }
  let revalidated = false;
  if (!dryRun && posts.length) {
    revalidated = await revalidate([
      ...posts.map((p) => `/current-affairs/${p.slug}`),
      "/current-affairs",
      "/",
    ]);
  }
  return { due: posts.length, published, revalidated };
}

interface QuizRow {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  time_limit_seconds: number | null;
  negative_marking: number;
  is_mock: boolean;
  status: string;
}

async function jobPublishQuiz(slug: string, dryRun: boolean) {
  const q = new URLSearchParams({
    select: "id,title,slug,description,time_limit_seconds,negative_marking,is_mock,status",
    slug: `eq.${slug}`,
  });
  const found = await sb(`quizzes?${q}`);
  if (!found.ok) throw new Error(`Supabase read failed (${found.status})`);
  const rows = found.data as QuizRow[];
  const quiz = rows[0];
  if (!quiz) throw new Error(`No quiz found with slug "${slug}"`);
  if (quiz.status === "published") {
    return { slug, already: true as const, published: [] as string[] };
  }
  if (quiz.status !== "draft") {
    throw new Error(`Quiz "${slug}" has status "${quiz.status}", not draft`);
  }
  const qc = await sb(
    `quiz_questions?${new URLSearchParams({ select: "id", quiz_id: `eq.${quiz.id}` })}`
  );
  const questionCount = Array.isArray(qc.data) ? qc.data.length : 0;
  const published: string[] = [];
  if (!dryRun) {
    const upd = await sb(`quizzes?id=eq.${quiz.id}`, "PATCH", { status: "published" });
    if (!upd.ok) throw new Error(`Flip failed for ${slug} (${upd.status})`);
    let tgNote = "";
    if (quiz.is_mock) {
      const tg = await announceMock({
        title: quiz.title,
        slug: quiz.slug,
        description: quiz.description,
        questionCount,
        durationMinutes:
          quiz.time_limit_seconds != null
            ? Math.round(quiz.time_limit_seconds / 60)
            : null,
        negativeMarking: quiz.negative_marking || 0,
      });
      if (!tg.ok) tgNote = " (telegram FAILED)";
    }
    published.push(`${slug}${tgNote}`);
  } else {
    published.push(`${slug} (dry run, ${questionCount} questions)`);
  }
  let revalidated = false;
  if (!dryRun) {
    revalidated = await revalidate([
      quiz.is_mock ? `/mock-tests/${slug}` : `/quiz/${slug}`,
      "/mock-tests",
      "/quiz",
    ]);
  }
  return { slug, already: false as const, published, revalidated, questionCount };
}

interface CategoryRow {
  id: string;
  name: string;
  slug: string;
}

/**
 * Merge duplicate categories — one-off cleanup (2026-11-15).
 *   1. "currentaffairs" (display name "Currentaffairs") -> rename to
 *      name "Current Affairs", slug "current-affairs" (no such row
 *      exists yet). If a "current-affairs" row appears first, merge
 *      into it instead.
 *   2. "sports-and-awards" -> merge into "sports": reassign every post
 *      and quiz that points at it, then delete the duplicate row.
 * The operations are fixed and explicit — this job takes no slugs from
 * the caller, so it cannot be pointed at an arbitrary category.
 * dry_run reports the counts without writing anything.
 */
async function jobMergeCategories(dryRun: boolean) {
  const found = await sb("categories?select=id,name,slug");
  if (!found.ok) throw new Error(`Supabase read failed (${found.status})`);
  const categories = found.data as CategoryRow[];
  const bySlug = new Map(categories.map((c) => [c.slug, c]));

  // Count every row (any status) referencing a category, paging past
  // PostgREST's 1000-row cap.
  async function countRefs(table: string, categoryId: string): Promise<number> {
    let total = 0;
    let offset = 0;
    for (;;) {
      const q = new URLSearchParams({
        select: "id",
        category_id: `eq.${categoryId}`,
        limit: "1000",
        offset: String(offset),
      });
      const r = await sb(`${table}?${q}`);
      if (!r.ok) throw new Error(`Supabase read failed (${r.status})`);
      const rows = Array.isArray(r.data) ? r.data : [];
      total += rows.length;
      if (rows.length < 1000) break;
      offset += 1000;
    }
    return total;
  }

  // Reassign every post + quiz from one category to another.
  async function reassign(fromId: string, toId: string): Promise<void> {
    const rp = await sb(`posts?category_id=eq.${fromId}`, "PATCH", {
      category_id: toId,
    });
    if (!rp.ok) throw new Error(`Reassign posts failed (${rp.status})`);
    const rq = await sb(`quizzes?category_id=eq.${fromId}`, "PATCH", {
      category_id: toId,
    });
    if (!rq.ok) throw new Error(`Reassign quizzes failed (${rq.status})`);
  }

  const operations: Record<string, unknown>[] = [];

  // --- 1. Rename "currentaffairs" -> "Current Affairs" / "current-affairs".
  const ca = bySlug.get("currentaffairs");
  const caTarget = bySlug.get("current-affairs");
  if (!ca) {
    operations.push({
      op: "rename",
      from: "currentaffairs",
      note: "source row not found — already done?",
    });
  } else if (caTarget) {
    const posts = await countRefs("posts", ca.id);
    const quizzes = await countRefs("quizzes", ca.id);
    if (!dryRun) {
      await reassign(ca.id, caTarget.id);
      const del = await sb(`categories?id=eq.${ca.id}`, "DELETE");
      if (!del.ok) throw new Error(`Delete category failed (${del.status})`);
    }
    operations.push({
      op: "merge",
      from: "currentaffairs",
      to: "current-affairs",
      posts_reassigned: posts,
      quizzes_reassigned: quizzes,
      deleted: !dryRun,
    });
  } else {
    if (!dryRun) {
      const upd = await sb(`categories?id=eq.${ca.id}`, "PATCH", {
        name: "Current Affairs",
        slug: "current-affairs",
      });
      if (!upd.ok) throw new Error(`Rename category failed (${upd.status})`);
    }
    operations.push({
      op: "rename",
      from: "currentaffairs",
      to: "current-affairs",
      name: "Current Affairs",
      renamed: !dryRun,
    });
  }

  // --- 2. Merge "sports-and-awards" into "sports".
  const sa = bySlug.get("sports-and-awards");
  const sp = bySlug.get("sports");
  if (!sa) {
    operations.push({
      op: "merge",
      from: "sports-and-awards",
      note: "source row not found — already done?",
    });
  } else if (!sp) {
    if (!dryRun) {
      const upd = await sb(`categories?id=eq.${sa.id}`, "PATCH", {
        name: "Sports",
        slug: "sports",
      });
      if (!upd.ok) throw new Error(`Rename category failed (${upd.status})`);
    }
    operations.push({
      op: "rename",
      from: "sports-and-awards",
      to: "sports",
      name: "Sports",
      renamed: !dryRun,
    });
  } else {
    const posts = await countRefs("posts", sa.id);
    const quizzes = await countRefs("quizzes", sa.id);
    if (!dryRun) {
      await reassign(sa.id, sp.id);
      const del = await sb(`categories?id=eq.${sa.id}`, "DELETE");
      if (!del.ok) throw new Error(`Delete category failed (${del.status})`);
    }
    operations.push({
      op: "merge",
      from: "sports-and-awards",
      to: "sports",
      posts_reassigned: posts,
      quizzes_reassigned: quizzes,
      deleted: !dryRun,
    });
  }

  let revalidated = false;
  if (!dryRun) {
    revalidated = await revalidate([
      "/",
      "/current-affairs",
      "/category/current-affairs",
      "/category/sports",
    ]);
  }
  return { operations, revalidated };
}

export async function POST(req: Request) {
  if (!authed(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!SB_URL || !SB_KEY) {
    return NextResponse.json({ error: "Worker not configured (Supabase)." }, { status: 503 });
  }
  let body: { job?: unknown; slug?: unknown; dry_run?: unknown } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Bad request." }, { status: 400 });
  }
  const job = String(body.job || "");
  const dryRun = body.dry_run === true;

  try {
    if (job === "publish-due-posts") {
      const r = await jobPublishDuePosts(dryRun);
      return NextResponse.json({ ok: true, job, dry_run: dryRun, ...r });
    }
    if (job === "list-scheduled") {
      const q = new URLSearchParams({
        select: "slug,title,published_at",
        status: "eq.scheduled",
        order: "published_at.asc",
      });
      const found = await sb(`posts?${q}`);
      if (!found.ok) throw new Error(`Supabase read failed (${found.status})`);
      const rows = found.data as { slug: string; title: string; published_at: string }[];
      return NextResponse.json({ ok: true, job, count: rows.length, posts: rows });
    }
    if (job === "get-post") {
      const slug = String(body.slug || "").trim();
      if (!slug) return NextResponse.json({ error: "slug required." }, { status: 400 });
      const q = new URLSearchParams({
        select: "id,slug,title,excerpt,content_html,status,published_at,cover_image,tags",
        slug: `eq.${slug}`,
      });
      const found = await sb(`posts?${q}`);
      if (!found.ok) throw new Error(`Supabase read failed (${found.status})`);
      const rows = found.data as Record<string, unknown>[];
      if (!rows.length) return NextResponse.json({ error: "Post not found." }, { status: 404 });
      return NextResponse.json({ ok: true, job, post: rows[0] });
    }
    if (job === "publish-quiz") {
      const slug = String(body.slug || "").trim();
      if (!slug) return NextResponse.json({ error: "slug required." }, { status: 400 });
      const r = await jobPublishQuiz(slug, dryRun);
      return NextResponse.json({ ok: true, job, dry_run: dryRun, ...r });
    }
    if (job === "quiz-stats") {
      const qq = await sb("quizzes?select=id,slug,status,title");
      const quizzes = (qq.ok && Array.isArray(qq.data) ? qq.data : []) as {
        id: string; slug: string; status: string; title: string;
      }[];
      let total = 0;
      const perQuiz: { slug: string; status: string; questions: number }[] = [];
      for (const qz of quizzes) {
        const qc = await sb(
          `quiz_questions?${new URLSearchParams({ select: "id", quiz_id: `eq.${qz.id}` })}`
        );
        const n = qc.ok && Array.isArray(qc.data) ? qc.data.length : 0;
        total += n;
        perQuiz.push({ slug: qz.slug, status: qz.status, questions: n });
      }
      return NextResponse.json({
        ok: true, job, quiz_count: quizzes.length, total_questions: total, per_quiz: perQuiz,
      });
    }
    if (job === "psc-scrape") {
      if (!TG_TOKEN) {
        return NextResponse.json({ error: "Worker not configured (Telegram)." }, { status: 503 });
      }
      const r = await runPscScrapeJob(
        {
          sbUrl: SB_URL,
          sbKey: SB_KEY,
          tgToken: TG_TOKEN,
          tgChannel: TG_CHANNEL,
          siteUrl: SITE_URL,
          revalidateUrl: REVALIDATE_URL,
          revalidateSecret: REVALIDATE_SECRET,
        },
        dryRun
      );
      return NextResponse.json({ ok: true, job, dry_run: dryRun, ...r });
    }
    if (job === "news-scrape") {
      const r = await runNewsScrapeJob();
      return NextResponse.json({ ok: true, job, ...r });
    }
    if (job === "create-post") {
      const b = body as {
        title?: unknown;
        slug?: unknown;
        excerpt?: unknown;
        content_html?: unknown;
        category_slug?: unknown;
        tags?: unknown;
        status?: unknown;
        published_at?: unknown;
        psc_relevance?: unknown;
      };
      const title = String(b.title || "").trim();
      const slug = String(b.slug || "").trim();
      const content_html = String(b.content_html || "").trim();
      if (!title || !slug || !content_html) {
        return NextResponse.json(
          { error: "title, slug, and content_html are required." },
          { status: 400 }
        );
      }
      const r = await createDraftPost(ctx(), {
        title,
        slug,
        excerpt: String(b.excerpt || ""),
        content_html,
        category_slug: String(b.category_slug || "current-affairs"),
        tags: Array.isArray(b.tags) ? b.tags.map(String) : ["daily-digest"],
        status: b.status === "scheduled" ? "scheduled" : "draft",
        published_at: typeof b.published_at === "string" ? b.published_at : undefined,
        psc_relevance:
          typeof b.psc_relevance === "string" && b.psc_relevance.trim()
            ? b.psc_relevance.trim()
            : undefined,
      });
      return NextResponse.json({ ok: true, job, ...r });
    }
    if (job === "publish-post") {
      if (!TG_TOKEN) {
        return NextResponse.json({ error: "Worker not configured (Telegram)." }, { status: 503 });
      }
      const b = body as { slug?: unknown; skip_telegram?: unknown; thumbnail_title?: unknown };
      const slug = String(b.slug || "").trim();
      if (!slug) return NextResponse.json({ error: "slug required." }, { status: 400 });
      const r = await publishDraftPost(ctx(), slug, {
        skipTelegram: b.skip_telegram === true,
        thumbnailTitle: typeof b.thumbnail_title === "string" && b.thumbnail_title.trim()
          ? b.thumbnail_title.trim()
          : undefined,
      });
      return NextResponse.json({ ok: true, job, ...r });
    }
    if (job === "delete-post") {
      const slug = String(body.slug || "").trim();
      if (!slug) return NextResponse.json({ error: "slug required." }, { status: 400 });
      const r = await deleteDraftPost(ctx(), slug);
      return NextResponse.json({ ok: true, job, ...r });
    }
    if (job === "create-category") {
      const b = body as { name?: unknown; slug?: unknown };
      const name = String(b.name || "").trim();
      const slug = String(b.slug || "").trim();
      if (!name || !slug) return NextResponse.json({ error: "name and slug are required." }, { status: 400 });
      const r = await createCategory(ctx(), name, slug);
      return NextResponse.json({ ok: true, job, ...r });
    }
    if (job === "announce-post") {
      const slug = String(body.slug || "").trim();
      if (!slug) return NextResponse.json({ error: "slug required." }, { status: 400 });
      const r = await announcePostBySlug(ctx(), slug);
      return NextResponse.json({ ok: true, job, ...r });
    }
    if (job === "update-post") {
      const b = body as {
        slug?: unknown;
        title?: unknown;
        excerpt?: unknown;
        content_html?: unknown;
        category_slug?: unknown;
        tags?: unknown;
        cover_image?: unknown;
        published_at?: unknown;
        psc_relevance?: unknown;
      };
      const slug = String(b.slug || "").trim();
      if (!slug) return NextResponse.json({ error: "slug required." }, { status: 400 });
      const r = await updatePost(ctx(), slug, {
        title: b.title === undefined ? undefined : String(b.title),
        excerpt: b.excerpt === undefined ? undefined : String(b.excerpt),
        content_html: b.content_html === undefined ? undefined : String(b.content_html),
        category_slug: b.category_slug === undefined ? undefined : String(b.category_slug),
        tags: Array.isArray(b.tags) ? (b.tags as unknown[]).map(String) : undefined,
        cover_image: b.cover_image === undefined ? undefined : String(b.cover_image),
        published_at: b.published_at === undefined ? undefined : String(b.published_at),
        psc_relevance: b.psc_relevance === undefined ? undefined : String(b.psc_relevance),
      });
      return NextResponse.json({ ok: true, job, ...r });
    }
    if (job === "create-quiz") {
      const b = body as {
        title?: unknown;
        slug?: unknown;
        description?: unknown;
        post_slug?: unknown;
        category_slug?: unknown;
        difficulty?: unknown;
        time_limit_seconds?: unknown;
        is_mock?: unknown;
        negative_marking?: unknown;
        exam_slug?: unknown;
        questions?: unknown;
        status?: unknown;
      };
      const questions = Array.isArray(b.questions) ? b.questions : [];
      const r = await createQuiz(ctx(), {
        title: String(b.title || ""),
        slug: String(b.slug || ""),
        description: String(b.description || ""),
        post_slug: String(b.post_slug || ""),
        category_slug: String(b.category_slug || ""),
        difficulty: String(b.difficulty || "medium"),
        time_limit_seconds:
          b.time_limit_seconds === null || b.time_limit_seconds === undefined
            ? null
            : Number(b.time_limit_seconds),
        is_mock: b.is_mock === true,
        negative_marking:
          b.negative_marking === null || b.negative_marking === undefined
            ? 0
            : Number(b.negative_marking),
        exam_slug: String(b.exam_slug || ""),
        questions: questions.map((q) => {
          const qq = q as {
            question?: unknown;
            options?: unknown;
            correct_index?: unknown;
            explanation?: unknown;
          };
          return {
            question: String(qq.question || ""),
            options: Array.isArray(qq.options) ? qq.options.map(String) : [],
            correct_index: Number(qq.correct_index ?? 0),
            explanation: String(qq.explanation || ""),
          };
        }),
        status: b.status === "published" ? "published" : "draft",
      });
      return NextResponse.json({ ok: true, job, ...r });
    }
    if (job === "merge-categories") {
      const r = await jobMergeCategories(dryRun);
      return NextResponse.json({ ok: true, job, dry_run: dryRun, ...r });
    }
    return NextResponse.json(
      { error: "Unknown job. Use publish-due-posts, publish-quiz, psc-scrape, news-scrape, create-post, publish-post, delete-post, create-quiz, or merge-categories." },
      { status: 400 }
    );
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Worker job failed." },
      { status: 500 }
    );
  }
}

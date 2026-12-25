import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";

/*
 * Instagram post reader.
 *
 * Instagram's public data is read with yt-dlp (open source, updated every few weeks when Instagram
 * changes): `yt-dlp -J --skip-download` returns only metadata, never the file. Our server therefore
 * sends one small request per post; the video or photo itself is downloaded by the visitor's
 * browser straight from Instagram's CDN (*.fbcdn.net / *.cdninstagram.com send
 * `Access-Control-Allow-Origin: *`), so no media ever passes through this server.
 *
 * Env:
 *   YTDLP_PATH   path of the yt-dlp binary (default "yt-dlp")
 *   YTDLP_PROXY  optional proxy for Instagram requests (http://user:pass@host:port)
 *   BLOCKED_IG_CODES  comma separated shortcodes removed on a takedown request (+ data/blocked-posts.txt)
 */

export type Variant = {
  url: string;
  label: string; // "720p", "Orijinal", "M4A"
  ext: "mp4" | "jpg" | "png" | "webp" | "m4a";
  width?: number;
  height?: number;
  size?: number; // bytes (HEAD request)
};

export type Media = {
  type: "video" | "photo";
  thumbnail: string;
  width?: number;
  height?: number;
  durationMs?: number;
  variants: Variant[]; // best first
  audio?: Variant; // separate AAC track (videos only)
};

export type PostKind = "reel" | "video" | "photo" | "carousel";

export type PostResult = {
  id: string; // shortcode
  kind: PostKind;
  title: string;
  author: { username: string };
  media: Media[];
  expiresAt: number; // ms epoch, when Instagram's CDN links stop working
};

export type IgErrorCode = "invalid_url" | "unsupported" | "not_found" | "no_media" | "blocked" | "busy" | "upstream";

export class IgError extends Error {
  code: IgErrorCode;
  retryAfter?: number; // seconds, for "busy"
  rateLimited: boolean; // Instagram refused us (trips the circuit breaker)

  constructor(code: IgErrorCode, message: string, retryAfter?: number, rateLimited = false) {
    super(message);
    this.code = code;
    this.retryAfter = retryAfter;
    this.rateLimited = rateLimited;
  }
}

/* ------------------------------------------------------------------ links */

const IG_HOST = /^(?:www\.|m\.)?(?:instagram\.com|instagr\.am)$/i;

export type PostLink = { code: string; path: "p" | "reel" | "tv" };
export type ParsedLink = PostLink | { unsupported: "story" | "profile" | "highlight" | "audio" };

/** Shortcode from any Instagram post / reel / IGTV link (share links with ?igsh=… too). */
export function parseLink(input: string): ParsedLink | null {
  const raw = input.trim();
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (!IG_HOST.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  // /p/X, /reel/X, /reels/X, /tv/X and /<username>/p/X, /<username>/reel/X
  for (let i = 0; i < Math.min(parts.length, 3); i++) {
    const seg = parts[i].toLowerCase();
    const code = parts[i + 1];
    if (["p", "reel", "reels", "tv"].includes(seg) && code && /^[A-Za-z0-9_-]{5,48}$/.test(code)) {
      return { code, path: seg === "p" ? "p" : seg === "tv" ? "tv" : "reel" };
    }
  }
  const first = parts[0]?.toLowerCase();
  if (first === "stories") return { unsupported: parts[1] === "highlights" ? "highlight" : "story" };
  if (first === "s") return { unsupported: "highlight" };
  if (first === "reels" && parts[1] === "audio") return { unsupported: "audio" };
  if (parts.length === 1 && /^[a-z0-9._]{1,30}$/i.test(parts[0])) return { unsupported: "profile" };
  return null;
}

/* ------------------------------------------------------------------ yt-dlp */

type YtFormat = { format_id?: string; url?: string; ext?: string; width?: number | null; height?: number | null; vcodec?: string | null; acodec?: string | null; tbr?: number | null };
type YtThumb = { url?: string; width?: number; height?: number };
type YtEntry = {
  _type?: string;
  id?: string;
  title?: string;
  description?: string;
  channel?: string;
  uploader_id?: string;
  duration?: number | null;
  width?: number | null;
  height?: number | null;
  thumbnail?: string;
  thumbnails?: YtThumb[];
  formats?: YtFormat[];
  entries?: YtEntry[];
};

const YTDLP = process.env.YTDLP_PATH || "yt-dlp";
let rateLimitedAt = 0; // last time Instagram refused us (shown in /api/health and the admin panel)
let rateLimitHits = 0;

function runYtDlp(link: string, proxy = ""): Promise<YtEntry> {
  const args = ["-J", "--skip-download", "--no-warnings", "--ignore-no-formats-error", "--no-cache-dir", "--socket-timeout", "10"];
  if (proxy) args.push("--proxy", proxy);
  args.push("--", link);
  return new Promise((resolve, reject) => {
    execFile(YTDLP, args, { timeout: 30_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        // The command line in err.message contains the proxy (with its password): never log it.
        let msg = `${stderr || ""} ${err.message || ""}`;
        if (proxy) msg = msg.split(proxy).join("<proxy>").replace(/\/\/[^@\s/]+@/g, "//<auth>@");
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return reject(new IgError("upstream", "İndirme motoru sunucuda bulunamadı."));
        if (proxy && /proxy|tunnel connection failed|407|connection refused|timed out|Unable to connect|Cannot connect|SOCKS/i.test(msg) && !/rate.?limit|429/i.test(msg)) {
          console.warn("[yt-dlp] proxy error:", msg.slice(0, 200));
          return reject(new IgError("upstream", "Instagram'a şu anda ulaşılamıyor. Lütfen biraz sonra tekrar deneyin."));
        }
        // Instagram limits anonymous reads per IP; checked first because its message also mentions login.
        if (/429|rate.?limit|Too Many Requests|checkpoint|please wait/i.test(msg)) {
          rateLimitedAt = Date.now();
          rateLimitHits++;
          console.warn("[yt-dlp] Instagram rate limit:", msg.slice(0, 200));
          return reject(new IgError("busy", "Instagram şu anda sunucumuzdan gelen istekleri geçici olarak sınırlıyor.", 600, true));
        }
        if (/empty media response|not available|does not exist|Unable to extract|404|private|login required|requested content is not available/i.test(msg)) {
          return reject(new IgError("not_found", "Gönderi bulunamadı. Silinmiş, gizli bir hesaba ait veya yalnızca giriş yapanlara açık olabilir."));
        }
        console.error("[yt-dlp]", msg.slice(0, 400));
        return reject(new IgError("upstream", "Instagram'a şu anda ulaşılamıyor. Lütfen biraz sonra tekrar deneyin."));
      }
      try {
        resolve(JSON.parse(stdout) as YtEntry);
      } catch {
        reject(new IgError("upstream", "Instagram'dan beklenmeyen bir yanıt geldi."));
      }
    });
  });
}

/* ------------------------------------------------------------------ mapping */

/** "xpv_progressive.INSTAGRAM.CLIPS.C3.720.dash_baseline_1_v1" → 720 (short side). */
function encodeShortSide(u: string): number | undefined {
  try {
    const efg = new URL(u).searchParams.get("efg");
    if (!efg) return undefined;
    const tag = String(JSON.parse(Buffer.from(efg, "base64").toString("utf8")).vencode_tag || "");
    const m = tag.match(/\.(\d{3,4})\./);
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** CDN link expiry (`oe` is a hex unix time). */
function expiryOf(u: string): number | undefined {
  try {
    const oe = new URL(u).searchParams.get("oe");
    return oe ? parseInt(oe, 16) * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** Largest image: the candidate without a size (s1080x1080) or crop (c…a_) step is the original upload. */
function bestImage(e: YtEntry): string {
  const list = (e.thumbnails ?? []).map((t) => t.url || "").filter(Boolean);
  const stp = (u: string) => {
    try {
      return new URL(u).searchParams.get("stp") || "";
    } catch {
      return "";
    }
  };
  return list.find((u) => !/_s\d+x\d+/.test(stp(u)) && !/^c[\d.]+a_/.test(stp(u))) || list.find((u) => /_s1080x1080/.test(stp(u)) && !/^c[\d.]+a_/.test(stp(u))) || list[list.length - 1] || e.thumbnail || "";
}

function toMedia(e: YtEntry): Media | null {
  const formats = e.formats ?? [];
  // Progressive MP4 = video + sound in one file (ids "0","1","2"…, not "dash-…").
  const progressive = formats.filter((f) => f.url && !String(f.format_id).startsWith("dash") && (f.ext === "mp4" || !f.ext));
  const audio = formats.find((f) => f.url && String(f.format_id).startsWith("dash") && (f.vcodec === "none" || !f.vcodec) && f.acodec && f.acodec !== "none");
  const cover = bestImage(e);
  if (progressive.length) {
    const seen = new Set<string>();
    const unique = progressive.filter((f) => {
      const key = new URL(f.url!).pathname;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const W = e.width || undefined;
    const H = e.height || undefined;
    const variants: Variant[] = unique.map((f) => {
      const short = encodeShortSide(f.url!);
      let width = f.width || undefined;
      let height = f.height || undefined;
      if (!width && short && W && H) {
        if (W <= H) [width, height] = [short, Math.round((short * H) / W)];
        else [width, height] = [Math.round((short * W) / H), short];
      }
      const p = Math.min(width ?? 0, height ?? 0) || short;
      return { url: f.url!, label: p ? `${p}p` : "MP4", ext: "mp4", width, height };
    });
    variants.sort((a, b) => Math.min(b.width ?? 0, b.height ?? 0) - Math.min(a.width ?? 0, a.height ?? 0));
    return {
      type: "video",
      thumbnail: e.thumbnail || cover,
      width: variants[0].width,
      height: variants[0].height,
      durationMs: e.duration ? Math.round(e.duration * 1000) : undefined,
      variants: variants.slice(0, 2),
      audio: audio?.url ? { url: audio.url, label: "M4A", ext: "m4a" } : undefined,
    };
  }
  if (!cover) return null;
  const ext = /\.png(\?|$)/i.test(cover) ? "png" : /\.webp(\?|$)/i.test(cover) ? "webp" : "jpg";
  return { type: "photo", thumbnail: cover, variants: [{ url: cover, label: "Orijinal", ext }] };
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36";

/** File size (and real pixel size for photos is unknown without decoding, so only bytes). */
async function sizeOf(u: string): Promise<number | undefined> {
  try {
    const r = await fetch(u, { method: "HEAD", headers: { "user-agent": UA }, signal: AbortSignal.timeout(4_000), cache: "no-store" });
    return r.ok ? Number(r.headers.get("content-length")) || undefined : undefined;
  } catch {
    return undefined;
  }
}

async function addSizes(r: PostResult) {
  await Promise.all(
    r.media.flatMap((m) => [
      ...m.variants.map(async (v) => {
        v.size = await sizeOf(v.url);
      }),
      (async () => {
        if (m.audio) m.audio.size = await sizeOf(m.audio.url);
      })(),
    ]),
  );
}

function buildResult(code: string, path: PostLink, j: YtEntry): PostResult {
  const entries = j._type === "playlist" ? (j.entries ?? []) : [j];
  const media = entries.map(toMedia).filter((m): m is Media => Boolean(m));
  if (!media.length) throw new IgError("no_media", "Bu gönderide indirilebilir video veya fotoğraf bulunamadı.");
  const kind: PostKind = media.length > 1 ? "carousel" : media[0].type === "photo" ? "photo" : path.path === "p" ? "video" : "reel";
  const username = j.channel || j.uploader_id || "";
  const caption = (j.description || "").replace(/\s+/g, " ").trim();
  const urls = media.flatMap((m) => [...m.variants.map((v) => v.url), m.thumbnail]);
  const expiries = urls.map(expiryOf).filter((n): n is number => Boolean(n));
  return {
    id: code,
    kind,
    title: caption.slice(0, 140) || (username ? `@${username} gönderisi` : "Instagram gönderisi"),
    author: { username },
    media,
    expiresAt: expiries.length ? Math.min(...expiries) : Date.now() + 6 * 3_600_000,
  };
}

/* ------------------------------------------------------------------ cache, breaker, queue, takedowns */

/*
 * Instagram limits anonymous reads per IP, so the server asks Instagram as rarely as possible:
 *  1. Memory cache, then a disk cache (DATA_DIR/ig-cache) that survives restarts and deploys.
 *     A result is kept until 30 minutes before Instagram's CDN links expire (at most 24 hours),
 *     so a popular Reels costs one Instagram request per day instead of one per visitor.
 *  2. "Not found" answers are remembered for 15 minutes.
 *  3. Circuit breaker: when Instagram rate-limits us, we stop asking for a while (10 min, doubling
 *     up to 2 h). Hammering a limited IP only makes the limit last longer. Cached posts still work.
 *  4. Requests for the same post at the same time share one lookup; at most 3 yt-dlp processes run.
 */

const DAY_MS = 24 * 3_600_000;
const MEM_MAX = 5_000;
const cache = new Map<string, { until: number; value: PostResult }>();
const notFound = new Map<string, number>(); // code -> until
const NOT_FOUND_TTL_MS = 15 * 60_000;

const DATA_DIR = process.env.DATA_DIR || `${process.cwd()}/data`;
const DISK_DIR = `${DATA_DIR}/ig-cache`;
const safeCode = (c: string) => /^[A-Za-z0-9_-]{5,48}$/.test(c);

async function diskGet(code: string): Promise<{ until: number; value: PostResult } | null> {
  if (!safeCode(code)) return null;
  try {
    const hit = JSON.parse(await readFile(`${DISK_DIR}/${code}.json`, "utf8")) as { until: number; value: PostResult };
    return hit.until > Date.now() ? hit : null;
  } catch {
    return null;
  }
}

async function diskPut(code: string, entry: { until: number; value: PostResult }) {
  if (!safeCode(code)) return;
  try {
    await mkdir(DISK_DIR, { recursive: true });
    const tmp = `${DISK_DIR}/${code}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(entry));
    await rename(tmp, `${DISK_DIR}/${code}.json`);
  } catch (e) {
    console.warn("[ig-cache] write failed:", (e as Error).message);
  }
}

/** Deletes expired disk entries (runs at most every 6 hours, in the background). */
let lastSweep = 0;
async function sweepDisk() {
  if (Date.now() - lastSweep < 6 * 3_600_000) return;
  lastSweep = Date.now();
  try {
    for (const f of await readdir(DISK_DIR)) {
      const p = `${DISK_DIR}/${f}`;
      try {
        const { until } = JSON.parse(await readFile(p, "utf8")) as { until: number };
        if (!(until > Date.now())) await unlink(p);
      } catch {
        await unlink(p).catch(() => {});
      }
    }
  } catch {
    /* folder does not exist yet */
  }
}

function remember(code: string, entry: { until: number; value: PostResult }) {
  if (cache.size >= MEM_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(code, entry);
}

/*
 * Routes to Instagram, tried in order, each with its own circuit breaker:
 *   1. "direct": the server's own IP (or YTDLP_PROXY if set).
 *   2. "proxy1", "proxy2"…: YTDLP_FALLBACK_PROXIES (comma separated). Used only for posts that are not
 *      cached while an earlier route is paused, so paid proxy traffic stays small.
 * A route that Instagram rate-limits pauses for 10 min, doubling up to 2 h; a proxy that fails to connect
 * pauses for 2 min. Proxy addresses never appear in logs or stats (only route names).
 */
type Route = { name: string; proxy: string; until: number; backoffMs: number; trips: number; calls: number; ok: number };
const ROUTES: Route[] = [
  { name: "direct", proxy: process.env.YTDLP_PROXY || "", until: 0, backoffMs: 0, trips: 0, calls: 0, ok: 0 },
  ...(process.env.YTDLP_FALLBACK_PROXIES || "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => /^(https?|socks5h?):\/\//i.test(p))
    .map((proxy, i) => ({ name: `proxy${i + 1}`, proxy, until: 0, backoffMs: 0, trips: 0, calls: 0, ok: 0 })),
];
function tripRoute(r: Route, rateLimited: boolean) {
  r.backoffMs = rateLimited ? Math.min(r.backoffMs ? r.backoffMs * 2 : 10 * 60_000, 2 * 3_600_000) : 2 * 60_000;
  r.until = Date.now() + r.backoffMs;
  r.trips++;
  console.warn(`[ig] route ${r.name} paused for ${Math.round(r.backoffMs / 60_000)} min (${rateLimited ? "Instagram rate limit" : "connection error"})`);
}
const openRoutes = () => ROUTES.filter((r) => Date.now() >= r.until);
const breakerOpen = () => openRoutes().length === 0;
const pausedError = () => {
  const next = Math.min(...ROUTES.map((r) => r.until));
  const sec = Math.max(30, Math.ceil((next - Date.now()) / 1000));
  return new IgError("busy", "Instagram şu anda sunucumuzdan gelen yeni istekleri geçici olarak sınırlıyor. Daha önce aranan gönderiler çalışmaya devam ediyor; bu gönderi için biraz sonra tekrar deneyin.", sec);
};

/** Asks Instagram through the first route that is not paused; moves on when a route is limited. */
async function lookup(url: string): Promise<YtEntry> {
  for (const r of ROUTES) {
    if (Date.now() < r.until) continue;
    r.calls++;
    try {
      const json = await runYtDlp(url, r.proxy);
      r.ok++;
      r.backoffMs = 0;
      return json;
    } catch (e) {
      if (e instanceof IgError && e.rateLimited) {
        tripRoute(r, true);
        continue;
      }
      // A proxy that cannot connect: skip it for a while and try the next route.
      if (r.proxy && e instanceof IgError && e.code === "upstream") {
        tripRoute(r, false);
        continue;
      }
      throw e;
    }
  }
  throw pausedError();
}

let blocked: Set<string> | null = null;
function blockedCodes(): Set<string> {
  if (blocked) return blocked;
  const ids = (process.env.BLOCKED_IG_CODES ?? "").split(",");
  try {
    const file = `${process.cwd()}/data/blocked-posts.txt`;
    if (existsSync(file)) ids.push(...readFileSync(file, "utf8").split(/\r?\n/));
  } catch {
    /* ignore */
  }
  blocked = new Set(ids.map((s) => s.replace(/#.*/, "").trim()).filter(Boolean));
  return blocked;
}

// yt-dlp is a separate process (~60–100 MB for a few seconds): keep only a few running at once.
const MAX_INFLIGHT = Number(process.env.YTDLP_CONCURRENCY) || 3;
const MAX_QUEUE = 120;
const QUEUE_WAIT_MS = 20_000;
let inflight = 0;
let upstreamCalls = 0;
let upstreamErrors = 0;
let memHits = 0;
let diskHits = 0;
const waiters: (() => void)[] = [];
const pending = new Map<string, Promise<PostResult>>();
const busy = () => new IgError("busy", "Şu anda yoğunluk var. Lütfen birkaç saniye sonra tekrar deneyin.", 10);

async function acquireSlot(): Promise<void> {
  if (inflight < MAX_INFLIGHT) {
    inflight++;
    return;
  }
  if (waiters.length >= MAX_QUEUE) throw busy();
  await new Promise<void>((resolve, reject) => {
    const wake = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const i = waiters.indexOf(wake);
      if (i >= 0) waiters.splice(i, 1);
      reject(busy());
    }, QUEUE_WAIT_MS);
    waiters.push(wake);
  });
}

function releaseSlot() {
  const next = waiters.shift();
  if (next) next();
  else inflight--;
}

/*
 * Development disk cache (never used in production): raw yt-dlp answers are saved to data/dev-ig/<code>.json
 * so testing the same posts on localhost does not keep asking Instagram.
 */
const DEV_CACHE_DIR = process.env.NODE_ENV === "production" ? "" : `${process.cwd()}/data/dev-ig`;

function readDevCache(code: string): YtEntry | null {
  if (!DEV_CACHE_DIR || !safeCode(code)) return null;
  try {
    const file = `${DEV_CACHE_DIR}/${code}.json`;
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")) as YtEntry) : null;
  } catch {
    return null;
  }
}

function writeDevCache(code: string, json: YtEntry) {
  if (!DEV_CACHE_DIR || !safeCode(code)) return;
  try {
    mkdirSync(DEV_CACHE_DIR, { recursive: true });
    writeFileSync(`${DEV_CACHE_DIR}/${code}.json`, JSON.stringify(json));
  } catch {
    /* dev convenience only */
  }
}

export async function getPost(link: PostLink): Promise<PostResult> {
  const { code } = link;
  if (blockedCodes().has(code)) throw new IgError("blocked", "Bu gönderi, hak sahibinin talebi üzerine Reelsindir üzerinden indirilemez.");
  const now = Date.now();
  const hit = cache.get(code);
  if (hit && now < hit.until) {
    memHits++;
    return hit.value;
  }
  if ((notFound.get(code) ?? 0) > now) throw new IgError("not_found", "Gönderi bulunamadı. Silinmiş, gizli bir hesaba ait veya yalnızca giriş yapanlara açık olabilir.");
  const running = pending.get(code);
  if (running) return running;

  const job = (async () => {
    const disk = await diskGet(code);
    if (disk) {
      diskHits++;
      remember(code, disk);
      return disk.value;
    }
    // Development only: reuse raw yt-dlp answers saved on disk while their CDN links are still valid.
    let json = readDevCache(code);
    if (json && buildResult(code, link, json).expiresAt < Date.now() + 20 * 60_000) json = null;
    if (!json) {
      if (breakerOpen()) throw pausedError();
      await acquireSlot();
      try {
        if (breakerOpen()) throw pausedError();
        upstreamCalls++;
        json = await lookup(`https://www.instagram.com/${link.path}/${code}/`);
        writeDevCache(code, json);
      } catch (e) {
        upstreamErrors++;
        if (e instanceof IgError && e.code === "not_found") notFound.set(code, Date.now() + NOT_FOUND_TTL_MS);
        throw e;
      } finally {
        releaseSlot();
      }
    }
    const result = buildResult(code, link, json);
    await addSizes(result);
    const entry = { until: Math.min(Date.now() + DAY_MS, result.expiresAt - 30 * 60_000), value: result };
    if (entry.until > Date.now()) {
      remember(code, entry);
      await diskPut(code, entry);
    }
    sweepDisk().catch(() => {});
    return result;
  })();
  pending.set(code, job);
  job.finally(() => pending.delete(code)).catch(() => {});
  return job;
}

/** Live numbers for monitoring (used by /api/health and the admin panel). */
export const igStats = () => ({
  inflight,
  queued: waiters.length,
  cached: cache.size,
  pending: pending.size,
  upstreamCalls,
  upstreamErrors,
  memHits,
  diskHits,
  rateLimitHits,
  lastRateLimit: rateLimitedAt ? new Date(rateLimitedAt).toISOString() : null,
  pausedForSec: breakerOpen() ? Math.ceil((Math.min(...ROUTES.map((r) => r.until)) - Date.now()) / 1000) : 0,
  routes: ROUTES.map((r) => ({ name: r.name, calls: r.calls, ok: r.ok, trips: r.trips, pausedForSec: Math.max(0, Math.ceil((r.until - Date.now()) / 1000)) })),
});

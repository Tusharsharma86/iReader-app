import AsyncStorage from '@react-native-async-storage/async-storage';
import { THUMB, type WidgetStory } from './NewsWidget';

const FEED_BASE = 'https://ireader.onrender.com/api/news/feed?topic=';
const MAX_ITEMS = 8; // per topic; widget shows top 5 of each

export interface FeedCache { stories: WidgetStory[]; at: number; }

const cacheKey = (topic: string) => `@widget_feed_v3_${topic}`;
// Pre-redesign cache (Breaking only) — used once so upgraded widgets aren't blank.
const LEGACY_BREAKING_KEY = '@widget_breaking_v1';

// Devanagari range — catches Hindi / Marathi / Sanskrit headlines.
const DEVANAGARI = /[ऀ-ॿ]/;
const HINDI_SOURCES = new Set([
  'Aaj Tak', 'NDTV India', 'Zee News Hindi', 'ABP News', 'Times Now Navbharat',
  'News18 India', 'Dainik Bhaskar', 'Amar Ujala', 'Jansatta', 'Punjab Kesari',
]);
const FRESH_MS = 90 * 60 * 1000; // Breaking tab only: "breaking-ish" cutoff

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function newestOf(articles: any[]): any {
  let best: any = articles[0];
  let bestT = -1;
  for (const a of articles) {
    const t = Date.parse(String(a?.publishedAt ?? ''));
    if (Number.isFinite(t) && t > bestT) { bestT = t; best = a; }
  }
  return best;
}

// Server feed items are { type: 'cluster', articles: [...] } or plain articles.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function flattenFeed(items: any[]): Array<{ p: any; count: number }> {
  const out: Array<{ p: any; count: number }> = [];
  for (const it of items) {
    if (it?.type === 'cluster' && Array.isArray(it.articles) && it.articles.length > 0) {
      if (it.collection) {
        // Theme rail = different stories on one subject; each stands alone.
        for (const a of it.articles) out.push({ p: a, count: 1 });
      } else {
        const names = new Set<string>();
        for (const a of it.articles) for (const s of (a?.sources ?? [])) if (s?.name) names.add(String(s.name));
        out.push({ p: newestOf(it.articles), count: Math.max(1, names.size) });
      }
    } else {
      const p = it?.primary ?? it;
      const srcs = Array.isArray(p?.sources) ? p.sources : [];
      out.push({ p, count: Number(p?.sourceCount ?? srcs.length ?? 1) || 1 });
    }
  }
  return out;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mapItems(raw: any, topic: string): WidgetStory[] {
  const items: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.feed) ? raw.feed : [];
  const now = Date.now();
  const out: WidgetStory[] = [];
  const seen = new Set<string>();
  for (const { p, count } of flattenFeed(items)) {
    const headline = String(p?.headline ?? '').trim();
    const summary = String(p?.summary ?? '');
    const publishedAt = String(p?.publishedAt ?? '');
    if (!headline) continue;
    if (DEVANAGARI.test(headline) || DEVANAGARI.test(summary)) continue;
    const srcs = Array.isArray(p?.sources) ? p.sources : [];
    const src = srcs[0];
    const srcName = String(src?.name ?? '');
    if (HINDI_SOURCES.has(srcName)) continue;

    if (topic === 'breaking') {
      // Only truly breaking: server-flagged OR ≥3 outlets OR fresh (<90 min).
      const ts = Date.parse(publishedAt);
      const fresh = Number.isFinite(ts) && now - ts < FRESH_MS;
      if (!p?.isBreaking && count < 3 && !fresh) continue;
    }

    const id = String(p?.id ?? src?.url ?? headline);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id, headline, source: srcName, sourceCount: count,
      imageUrl: String(p?.imageUrl ?? ''), url: String(src?.url ?? ''),
      publishedAt, summary,
    });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

export async function readFeedCache(topic: string): Promise<FeedCache | null> {
  try {
    let raw = await AsyncStorage.getItem(cacheKey(topic));
    if (!raw && topic === 'breaking') raw = await AsyncStorage.getItem(LEGACY_BREAKING_KEY);
    return raw ? (JSON.parse(raw) as FeedCache) : null;
  } catch { return null; }
}

export function fetchFeed(topic: string): Promise<FeedCache | null> {
  return withDeadline(fetchFeedInner(topic), 13000, null);
}

async function fetchFeedInner(topic: string): Promise<FeedCache | null> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 12000);
    const r = await fetch(FEED_BASE + encodeURIComponent(topic), { signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const stories = mapItems(await r.json(), topic);
    if (stories.length === 0) return null;
    const payload: FeedCache = { stories, at: Date.now() };
    AsyncStorage.setItem(cacheKey(topic), JSON.stringify(payload)).catch(() => {});
    return payload;
  } catch { return null; }
}

// ── Photos ───────────────────────────────────────────────────────────────────
// Why photos are fetched here and not by URL in <ImageWidget>:
// react-native-android-widget downloads every image URL itself while it draws,
// one after another, with no timeout, and decodes each at full size. The list
// draws all rows up front, so one slow or huge photo (Verge/Wired originals are
// several MB) holds the whole draw — the widget stays on "Loading…" — or runs it
// out of memory. Here we fetch small, cropped JPEGs in parallel with a hard
// time limit and hand the widget ready data: URIs; anything late is left blank.

const IMG_TIMEOUT_MS = 6000;
const IMG_MEM_MAX = 120;
const imgMem = new Map<string, string>(); // proxy URL -> data: URI

function proxyUrl(url: string, wDp: number, hDp: number): string {
  const clean = url.replace(/&#0?38;|&amp;/g, '&');
  const w = Math.min(900, Math.round(wDp * 3));
  const h = Math.min(900, Math.round(hDp * 3));
  return `https://wsrv.nl/?url=${encodeURIComponent(clean)}&w=${w}&h=${h}&fit=cover&output=jpg&q=70`;
}

function blobToDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ''));
    r.onerror = () => reject(new Error('read failed'));
    r.readAsDataURL(blob);
  });
}

// Hard deadline that doesn't rely on fetch honouring abort.
function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });
}

function fetchDataUri(url: string): Promise<string | null> {
  const hit = imgMem.get(url);
  if (hit) return Promise.resolve(hit);
  return withDeadline(fetchDataUriInner(url), IMG_TIMEOUT_MS + 500, null);
}

async function fetchDataUriInner(url: string): Promise<string | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), IMG_TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) return null;
    let uri = await blobToDataUri(await r.blob());
    // Some Android blobs carry no type; the proxy always returns JPEG.
    if (uri.startsWith('data:') && !uri.startsWith('data:image')) uri = uri.replace(/^data:[^;,]*/, 'data:image/jpeg');
    if (!uri.startsWith('data:image')) return null;
    if (imgMem.size >= IMG_MEM_MAX) imgMem.delete(imgMem.keys().next().value as string);
    imgMem.set(url, uri);
    return uri;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function imageJobs(stories: WidgetStory[]) {
  return stories
    .filter((s) => s.imageUrl?.startsWith('http'))
    .map((s) => ({ key: s.id, url: proxyUrl(s.imageUrl, THUMB, THUMB) }));
}

/** Photos already in memory — instant, for the first paint. */
export function cachedImages(stories: WidgetStory[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const j of imageJobs(stories)) {
    const hit = imgMem.get(j.url);
    if (hit) out[j.key] = hit;
  }
  return out;
}

/** Fetch all photos in parallel; resolves within about IMG_TIMEOUT_MS. */
export async function loadImages(stories: WidgetStory[]): Promise<Record<string, string>> {
  const jobs = imageJobs(stories);
  const got = await Promise.all(jobs.map((j) => fetchDataUri(j.url)));
  const out: Record<string, string> = {};
  jobs.forEach((j, i) => { if (got[i]) out[j.key] = got[i] as string; });
  return out;
}

// ── Sections: top 5 of each topic ────────────────────────────────────────────
export const PER_TOPIC = 5;

export const WIDGET_TOPICS = [
  { topic: 'breaking',       label: 'Breaking', color: '#FF5555' },
  { topic: 'technology',     label: 'Tech',     color: '#4A90D9' },
  { topic: 'india-politics', label: 'India',    color: '#FF9500' },
  { topic: 'geopolitics',    label: 'World',    color: '#4ECDC4' },
  { topic: 'markets',        label: 'Markets',  color: '#22C55E' },
  { topic: 'business',       label: 'Business', color: '#A29BFE' },
] as const;

export interface WidgetSection { topic: string; label: string; color: string; stories: WidgetStory[]; }

// Same story can rank in two topics; show it once, in the first.
function toSections(byTopic: Array<FeedCache | null>): WidgetSection[] {
  const seen = new Set<string>();
  const out: WidgetSection[] = [];
  WIDGET_TOPICS.forEach((t, i) => {
    const picked: WidgetStory[] = [];
    for (const s of byTopic[i]?.stories ?? []) {
      const k = s.headline.toLowerCase();
      if (seen.has(s.id) || seen.has(k)) continue;
      seen.add(s.id); seen.add(k);
      picked.push(s);
      if (picked.length >= PER_TOPIC) break;
    }
    if (picked.length) out.push({ topic: t.topic, label: t.label, color: t.color, stories: picked });
  });
  return out;
}

/** Saved copies only — instant. */
export async function readAllCached(): Promise<WidgetSection[]> {
  return toSections(await Promise.all(WIDGET_TOPICS.map((t) => readFeedCache(t.topic))));
}

/** All topics in parallel; a topic that fails falls back to its saved copy. */
export async function fetchAllSections(): Promise<WidgetSection[]> {
  const got = await Promise.all(
    WIDGET_TOPICS.map(async (t) => (await fetchFeed(t.topic)) ?? (await readFeedCache(t.topic))),
  );
  return toSections(got);
}

export const allStories = (sections: WidgetSection[]) => sections.flatMap((s) => s.stories);

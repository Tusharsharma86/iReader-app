import AsyncStorage from '@react-native-async-storage/async-storage';
import type { WidgetStory } from './NewsWidget';

const FEED_BASE = 'https://ireader.onrender.com/api/news/feed?topic=';
const MAX_ITEMS = 25; // list scrolls

export interface FeedCache { stories: WidgetStory[]; at: number; }

const cacheKey = (topic: string) => `@widget_feed_v2_${topic}`;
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

export async function fetchFeed(topic: string): Promise<FeedCache | null> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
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

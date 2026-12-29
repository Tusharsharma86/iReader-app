// AI Feed data: same tabs as the main feed, each story with up to 5 AI
// points the server prepared ahead of time (/feed?points=1). Kept in memory
// and AsyncStorage, and prefetched for every tab at app start, so the AI Feed
// opens on ready cards with no spinner and no wait on a model.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Image } from 'expo-image';
import type { Story } from '../components/StoryCard';
import { isBlockedHeadline } from './contentFilters';
import { importanceDecay, importanceDecayScore, storyBreadth } from './importance';
import { entityBoostScore } from './entityFollowStore';
import { rankStories } from './personalization';

const FEED_API = 'https://ireader.onrender.com/api/news/feed';
const CACHE_PREFIX = '@aifeed_v9_'; // v9: server cardSummary
const MAX_CARDS = 60;
const MAX_STORIES_PER_CARD = 8;

// Same tabs, labels, icons and colours as the main feed (app/index.tsx).
export const AI_TABS = [
  { topic: 'myspace',        label: 'MySpace',  icon: 'sparkles-outline' as const,    color: '#FF6B9D' },
  { topic: 'breaking',       label: 'Breaking', icon: 'flash-outline' as const,        color: '#FF5555' },
  { topic: 'technology',     label: 'Tech',     icon: 'laptop-outline' as const,       color: '#4A90D9' },
  { topic: 'india-politics', label: 'India',    icon: 'flag-outline' as const,         color: '#FF9500' },
  { topic: 'geopolitics',    label: 'World',    icon: 'globe-outline' as const,        color: '#4ECDC4' },
  { topic: 'markets',        label: 'Markets',  icon: 'trending-up-outline' as const,  color: '#22C55E' },
  { topic: 'business',       label: 'Business', icon: 'briefcase-outline' as const,    color: '#A29BFE' },
] as const;
export type AiTopic = typeof AI_TABS[number]['topic'];
export const REAL_AI_TOPICS = AI_TABS.filter(t => t.topic !== 'myspace').map(t => t.topic);

export interface AiCard {
  key: string;
  kicker: string;                       // cluster label, or the outlet for a single
  primary: Story;
  allStories: Story[];
  sources: { name: string; url: string }[];
  points: string[] | null;              // AI points, null until the server has them
  imageUrl: string;                     // first of images
  images: string[];                     // pictures to try in order (lead, same-story reports)
  summary: string;
  newestAt: string;
  category: string;
}

type ApiStory = Story & { type?: string; aiPoints?: string[]; cardSummary?: string };
interface ApiItem {
  type?: string;
  topicTitle?: string;
  topicSummary?: string;
  cardSummary?: string;
  collection?: boolean;
  articles?: ApiStory[];
  aiPoints?: string[];
}

const LIVE_BLOG_RE = /\b(live( blog| updates?)?|live:|\s[-–]\s*live\s*$|rolling coverage|as it happens)\b/i;
const INDIA_DEAL_RE = /\b(emi|bank offer|under ₹|under rs\.?|under inr|percent off|flipkart|amazon (sale|prime day|great)|big billion)\b/i;

function decode(s: string): string {
  return s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

function isExcluded(s?: { headline?: string; summary?: string; sources?: { name?: string }[] }): boolean {
  if (!s) return true;
  const source = s.sources?.[0]?.name;
  const opts = { allowSports: true, allowEntertainment: true };
  if (isBlockedHeadline(s.headline ?? '', source, opts)) return true;
  if (s.summary && isBlockedHeadline(s.summary, source, opts)) return true;
  if (INDIA_DEAL_RE.test(`${s.headline || ''} ${s.summary || ''}`)) return true;
  return false;
}

function dedupeSources(arr: { name: string; url: string }[]): { name: string; url: string }[] {
  const seen = new Set<string>();
  const out: { name: string; url: string }[] = [];
  for (const s of arr) {
    const k = (s?.name || '').toLowerCase().trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push({ name: s.name, url: s.url });
  }
  return out;
}

function cleanPoints(p?: string[]): string[] | null {
  if (!Array.isArray(p)) return null;
  const out = p.map(x => decode(String(x ?? ''))).filter(x => x.length > 10).slice(0, 5);
  return out.length >= 3 ? out : null;
}

function newestOf(stories: Story[]): string {
  let best = 0; let iso = stories[0]?.publishedAt ?? '';
  for (const s of stories) {
    const t = Date.parse(s.publishedAt ?? '');
    if (Number.isFinite(t) && t > best) { best = t; iso = s.publishedAt; }
  }
  return iso;
}

// Lead story of a cluster: the report that best matches the cluster's own
// title (a cluster can carry an off-topic member), not a live blog; a
// picture only breaks ties.
function titleMatch(headline: string, title: string): number {
  const words = new Set(title.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
  if (words.size === 0) return 0;
  return (headline.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).filter(w => words.has(w)).length / words.size;
}
function pickPrimary(articles: Story[], title: string): Story {
  const pool0 = articles.filter(s => !LIVE_BLOG_RE.test(s.headline ?? ''));
  const pool = pool0.length ? pool0 : articles;
  let best = pool[0]; let bestScore = -1;
  for (const s of pool) {
    const score = titleMatch(s.headline ?? '', title) * 10 + (s.imageUrl ? 1 : 0);
    if (score > bestScore) { best = s; bestScore = score; }
  }
  return best;
}

// Card text: the first candidate that reads like a real summary. Skips
// newsletter/promo blurbs and ones that only repeat the headline.
const PROMO_RE = /\b(become a .{0,20}member|subscribe|sign up|newsletter|click here|download the app|read more at)\b/i;
function pickSummary(headline: string, cands: (string | undefined)[]): string {
  let fallback = '';
  for (const c of cands) {
    const t = decode(c ?? '').trim();
    if (!t || PROMO_RE.test(t)) continue;
    const repeat = titleMatch(t, headline) >= 0.7 && t.length < headline.length * 1.6;
    if (t.length >= 40 && !repeat) return t;
    // Never a blank card: a short line beats nothing, if it adds to the headline.
    if (!repeat && t.length >= 15 && t.length > fallback.length) fallback = t;
  }
  return fallback;
}

function singleCard(s: ApiStory, category: string): AiCard | null {
  if (!s?.headline || !s.publishedAt || LIVE_BLOG_RE.test(s.headline) || isExcluded(s)) return null;
  const sources = dedupeSources(s.sources ?? []);
  return {
    key: `${category}:${s.id}`,
    kicker: sources[0]?.name ?? '',
    primary: s,
    allStories: [s],
    sources,
    points: cleanPoints(s.aiPoints),
    imageUrl: s.imageUrl || '',
    images: s.imageUrl ? [s.imageUrl] : [],
    summary: pickSummary(s.headline ?? '', [s.cardSummary, s.aiSummary, s.summary]),
    newestAt: s.publishedAt,
    category,
  };
}

export function parseAiFeed(raw: unknown, category: string): AiCard[] {
  const items: ApiItem[] = Array.isArray(raw) ? raw as ApiItem[]
    : Array.isArray((raw as { feed?: unknown })?.feed) ? (raw as { feed: ApiItem[] }).feed : [];
  const out: AiCard[] = [];
  for (const it of items) {
    if (it.type === 'cluster' && Array.isArray(it.articles) && it.articles.length > 0) {
      if (it.collection) {
        // A theme rail holds different stories: each gets its own card.
        for (const a of it.articles) { const c = singleCard(a, category); if (c) out.push(c); }
        continue;
      }
      const articles = it.articles.filter(a => a?.headline && !isExcluded(a));
      if (articles.length === 0) continue;
      const title = `${it.topicTitle ?? ''} ${it.topicSummary ?? ''}`;
      const primary = pickPrimary(articles, title);
      const stories = articles.slice(0, MAX_STORIES_PER_CARD);
      // Reports about this story: the lead, plus any member matching the
      // cluster title or the lead's own headline (drops off-topic members).
      const lead = primary.headline ?? '';
      const fit = (a: Story) => a === primary ? 99
        : titleMatch(a.headline ?? '', title) + titleMatch(a.headline ?? '', lead);
      // One shared word (e.g. "bill") is not enough: needs a fifth of the
      // title's words or nearly a third of the lead headline's.
      const onStory = articles.filter(a => a === primary
        || titleMatch(a.headline ?? '', title) >= 0.2 || titleMatch(a.headline ?? '', lead) >= 0.3);
      // Pictures to try, best first: lead's, then same-story reports'.
      const images = [...new Set(onStory.filter(a => a.imageUrl)
        .sort((a, b) => fit(b) - fit(a)).map(a => a.imageUrl as string))].slice(0, 4);
      const imageUrl = images[0] ?? '';
      // Lead's outlet first, so the card names the outlet whose headline it shows.
      const leadName = (primary.sources?.[0]?.name ?? '').toLowerCase();
      const allSources = dedupeSources(articles.flatMap(a => a.sources ?? []));
      const sources = [
        ...allSources.filter(x => x.name.toLowerCase() === leadName),
        ...allSources.filter(x => x.name.toLowerCase() !== leadName),
      ];
      out.push({
        key: `${category}:${primary.id}`,
        kicker: decode(it.topicTitle ?? ''),
        primary,
        allStories: stories,
        sources,
        points: cleanPoints(it.aiPoints),
        imageUrl,
        images,
        summary: pickSummary(lead, [it.cardSummary, it.topicSummary, primary.aiSummary, primary.summary,
          ...onStory.filter(a => a !== primary).flatMap(a => [a.aiSummary, a.summary])]),
        newestAt: newestOf(onStory),   // same-story reports only
        category,
      });
    } else {
      const c = singleCard(it as ApiStory, category);
      if (c) out.push(c);
    }
  }
  // One card per story (a story can sit in a rail and stand alone too).
  const seen = new Set<string>();
  return out.filter(c => (seen.has(c.key) ? false : (seen.add(c.key), true)));
}

// Importance x decay, the same formula the main feed and server use.
export function rankAiCards(cards: AiCard[]): AiCard[] {
  return cards
    .map(c => {
      const hoursOld = Math.max(0, (Date.now() - (Date.parse(c.newestAt) || 0)) / 3_600_000);
      const names = c.sources.map(s => s.name);
      const decay = importanceDecay(storyBreadth(names.length, c.allStories.length), hoursOld);
      const boost = entityBoostScore(c.primary.headline ?? '', c.summary) * decay * 0.25;
      return { c, score: importanceDecayScore(names, c.allStories.length, hoursOld) + boost };
    })
    .sort((a, b) => b.score - a.score)
    .map(x => x.c);
}

// MySpace: the best of every tab, one card per story, in the personal order
// the main feed's MySpace uses.
function buildMySpace(): AiCard[] {
  const seen = new Set<string>();
  const pool: AiCard[] = [];
  for (const t of REAL_AI_TOPICS) {
    for (const c of (mem[t]?.cards ?? []).slice(0, 25)) {
      const k = (c.primary.sources?.[0]?.url || c.primary.headline).toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      pool.push(c);
    }
  }
  const proxies = pool.map((c, i) => ({
    _i: i,
    headline: c.primary.headline,
    aiSummary: c.summary,
    sources: c.sources,
    _articleCount: c.allStories.length,
    publishedAt: c.newestAt,
  }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (rankStories(proxies as any) as any[]).map((p: any) => pool[p._i]).slice(0, MAX_CARDS);
}

// ── Store ──────────────────────────────────────────────────────────────────
type Entry = { cards: AiCard[]; at: number };
const mem: Partial<Record<AiTopic, Entry>> = {};
const listeners = new Set<(topic: AiTopic) => void>();
const inflight = new Map<string, Promise<AiCard[]>>();

function emit(topic: AiTopic) { for (const l of listeners) l(topic); }
export function subscribeAiFeed(fn: (topic: AiTopic) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function getAiCards(topic: AiTopic): Entry | null {
  if (topic === 'myspace') {
    const parts = REAL_AI_TOPICS.map(t => mem[t]).filter(Boolean) as Entry[];
    if (parts.length === 0) return null;
    return { cards: buildMySpace(), at: Math.min(...parts.map(p => p.at)) };
  }
  return mem[topic] ?? null;
}

// Restore every tab from disk into memory (instant first paint).
let restored: Promise<void> | null = null;
export function restoreAiFeed(): Promise<void> {
  if (!restored) {
    restored = (async () => {
      try {
        const keys = REAL_AI_TOPICS.map(t => CACHE_PREFIX + t);
        const rows = await AsyncStorage.multiGet(keys);
        rows.forEach(([k, v]) => {
          if (!v) return;
          const t = k.slice(CACHE_PREFIX.length) as AiTopic;
          if (mem[t]) return;
          try {
            const e = JSON.parse(v) as Entry;
            if (Array.isArray(e.cards)) mem[t] = e;
          } catch {}
        });
      } catch {}
      for (const t of REAL_AI_TOPICS) if (mem[t]) emit(t);
      emit('myspace');
    })();
  }
  return restored;
}

async function fetchOne(topic: AiTopic): Promise<AiCard[]> {
  const run = async () => {
    let r: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        r = await fetch(`${FEED_API}?topic=${topic}&points=1`);
        if (r.ok) break;
        if (r.status !== 502 && r.status !== 503) break;
      } catch { r = null; }
      await new Promise(res => setTimeout(res, 6000)); // Render cold start
    }
    if (!r || !r.ok) throw new Error(r ? `HTTP ${r.status}` : 'Network error');
    const cards = rankAiCards(parseAiFeed(await r.json(), topic)).slice(0, MAX_CARDS);
    if (cards.length > 0) {
      const entry = { cards, at: Date.now() };
      mem[topic] = entry;
      AsyncStorage.setItem(CACHE_PREFIX + topic, JSON.stringify(entry)).catch(() => {});
      emit(topic);
      emit('myspace');
      // Pictures of the first cards load before the tab is opened.
      const urls = cards.slice(0, 6).map(c => c.imageUrl).filter(Boolean) as string[];
      if (urls.length) Image.prefetch(urls).catch(() => {});
    }
    return cards;
  };
  let p = inflight.get(topic);
  if (!p) {
    p = run().finally(() => { inflight.delete(topic); });
    inflight.set(topic, p);
  }
  return p;
}

// Fetch one tab (MySpace = every tab). Throws only when nothing could be loaded.
export async function refreshAiTab(topic: AiTopic): Promise<AiCard[]> {
  if (topic === 'myspace') {
    const res = await Promise.allSettled(REAL_AI_TOPICS.map(t => fetchOne(t)));
    if (res.every(r => r.status === 'rejected')) throw (res[0] as PromiseRejectedResult).reason;
    return getAiCards('myspace')?.cards ?? [];
  }
  return fetchOne(topic);
}

// How many of the first cards still lack points (server still preparing).
export function missingPointsTop(cards: AiCard[], n = 10): number {
  return cards.slice(0, n).filter(c => !c.points).length;
}

// App start: restore from disk, then fetch every tab one by one in the
// background (spaced so the server is not hit with six builds at once).
let prefetchStarted = false;
export function prefetchAllAiTabs(): void {
  if (prefetchStarted) return;
  prefetchStarted = true;
  (async () => {
    await restoreAiFeed();
    for (const t of REAL_AI_TOPICS) {
      const e = mem[t];
      if (e && Date.now() - e.at < 10 * 60_000) continue;
      try { await fetchOne(t); } catch {}
      await new Promise(res => setTimeout(res, 1500));
    }
  })().catch(() => {});
}

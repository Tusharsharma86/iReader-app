import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import * as WebBrowser from 'expo-web-browser';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  AppState,
  BackHandler,
  Dimensions,
  FlatList,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { type Story, getSourceDomain, domainFromUrl } from '../components/StoryCard';
import { useSettings } from '../contexts/SettingsContext';
import { useSource } from '../contexts/SourceContext';
import { tabBarTranslateY, useTabBarAutoHide } from '../utils/tabBarAnim';
import { trackAiUsage, trackArticleRead } from '../utils/usageTracker';
import { trackArticleOpen, trackDeepDive } from '../utils/personalization';
import { toggleFollow, isFollowing, loadFollowed } from '../utils/followStore';
import { toggleFollowEntity, getFollowedEntities, clearFollowedEntities, entityBoostScore } from '../utils/entityFollowStore';
import { importanceDecayScore, importanceDecay, storyBreadth } from '../utils/importance';
import { FALLBACK_IMG } from '../utils/fallback';
import { darken, lighten, getArticleColor } from '../utils/colors';
import { isBlockedHeadline } from '../utils/contentFilters';
import { AI_TABS, type AiCard, type AiTopic, getAiCards, missingPointsTop, prefetchAllAiTabs, refreshAiTab, restoreAiFeed, subscribeAiFeed } from '../utils/aiFeedStore';

const FEED_API_BASE = 'https://ireader.onrender.com/api/news/feed';
const DD_PREWARM_ENABLED: boolean = false;
const DEEPDIVE_API = 'https://ireader.onrender.com/api/news/deepdive';
const ASK_API = 'https://ireader.onrender.com/api/news/ask';
const CACHE_PREFIX = '@deepdive_v8_'; // v8 — cache cleared
const ASK_CACHE_PREFIX = '@ask_v1_';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Ported from web/src/screens/AIFeedScreen.tsx so both platforms get the
// same editorial style/structure from the AI, not just whatever the model
// defaults to without guidance.
const DEEPDIVE_SYSTEM_PROMPT = `You are an experienced journalist and editor writing for a modern mobile news app.

Your task is to synthesize multiple articles covering the same story into a single, clear, engaging narrative.

OBJECTIVES
* Help readers understand the story
* Surface the most important facts, numbers, and implications.
* Eliminate repetition across sources.
* Present one coherent narrative instead of a source-by-source summary.

OUTPUT
1. Key Insight - As is
2. Key Metrics - Extract up to 5 of the most important numbers, dates, percentages, or facts. Only include metrics that materially improve understanding.
3. Narrative - Write a concise, flowing story. Combine context, significance, risks, and outlook naturally. Use short paragraphs optimized for mobile reading.

EDITORIAL RULES
* Prioritize facts over opinions.
* Avoid repeating entities, numbers, or concepts.
* Do not describe what each publication reported unless there is meaningful disagreement.
* Remove tangential information that does not support the central story.
* Every paragraph must add new information.
* Prefer active voice and concrete language.
* Explain why the story matters without explicitly using phrases like "Why it matters."

STYLE
* Similar to Reuters, Bloomberg, Financial Times, or The Economist.
* Clear, intelligent, and concise.
* Informative rather than sensational.
* Avoid generic AI phrases, filler, and unnecessary summaries.

QUALITY CHECK
Before returning: Is there a single dominant narrative? Have all repeated facts been removed? Are the key numbers surfaced separately? Can a reader understand the story in under one minute? Does the final paragraph leave the reader with the most important implication or likely outcome?`;

const VIOLET = '#b994ff';
const GOLD = '#FFC542';

const TOPIC_QUEUE = ['breaking', 'technology', 'india-politics', 'geopolitics', 'markets', 'business'];

interface ApiItem { type?: string; articles?: Story[]; collection?: boolean; }
interface FeedItem {
  primary: Story;
  allStories: Story[];
  sources: { name: string; url: string }[];
}
interface TldrSection { heading: string; bullets: string[]; }
interface StorySection { heading: string; body: string; }
interface DeepDiveData {
  tldr: string[];
  tldrSections?: TldrSection[];
  quote?: { text: string; by: string } | null;
  narrative: string;
  storySections?: StorySection[];
  degraded?: boolean;
  insight: string;
  keyMetrics?: string[];
  questions: string[];
  tags: string[];
  keyPeople?: string[];
  keyCompanies?: string[];
  topics?: string[];
  articlesRead?: number;
  articlesAttempted?: number;
  confidence?: number;
}

const METRIC_RE = /(?:\$[\d,.]+[BMKTbmkt]?\b|\d[\d,.]*\s*(?:billion|million|trillion|percent|%|bps|basis points)\b|\d{1,2}(?:\/\d{1,2})?(?:\/\d{2,4})|\b(?:Q[1-4]|FY)\s*\d{2,4})/gi;
function extractMetrics(text: string): string[] {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const s of sentences) {
    if (!METRIC_RE.test(s)) continue;
    METRIC_RE.lastIndex = 0;
    const clean = s.replace(/\*\*/g, '').trim();
    if (clean.length > 120 || clean.length < 15) continue;
    const key = clean.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 5) break;
  }
  return out;
}

function dedupeSources(arr: { name: string; url: string }[]): { name: string; url: string }[] {
  const seen = new Set<string>();
  const out: { name: string; url: string }[] = [];
  for (const s of arr) {
    const k = (s.name || '').toLowerCase().trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push({ name: s.name, url: s.url });
  }
  return out;
}

// Extra deal/discount vocabulary specific to Indian-market e-commerce
// promos, not covered by the shared isBlockedHeadline (which is tuned for
// Digest's Breaking/India/World/Markets/Tech/Business categories).
const INDIA_DEAL_RE = /\b(emi|bank offer|under ₹|under rs\.?|under inr|percent off|flipkart|amazon (sale|prime day|great)|big billion)\b/i;
function isExcluded(s?: { headline?: string; summary?: string; sources?: { name?: string }[] }): boolean {
  if (!s) return false;
  const source = s.sources?.[0]?.name;
  const opts = { allowSports: true, allowEntertainment: true };
  if (isBlockedHeadline(s.headline ?? '', source, opts)) return true;
  if (s.summary && isBlockedHeadline(s.summary, source, opts)) return true;
  if (INDIA_DEAL_RE.test(`${s.headline || ''} ${s.summary || ''}`)) return true;
  return false;
}

// Trust the server's clusters as-is — no client-side merging or headline-similarity
// dedupe. Theme collections are filtered out at the load site.
const LIVE_BLOG_RE = /\b(live( blog| updates?)?|live:|\s[-–]\s*live\s*$|rolling coverage|as it happens)\b/i;

function topicMatchScore(headline: string, topicTitle: string): number {
  if (!topicTitle || !headline) return 0;
  const topicWords = new Set((topicTitle.toLowerCase().match(/[a-z]{4,}/g) ?? []));
  return (headline.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter(w => topicWords.has(w)).length;
}

function pickPrimary(articles: Story[], topicTitle: string): Story {
  const nonLive = articles.filter(s => !LIVE_BLOG_RE.test(s.headline ?? ''));
  const pool = nonLive.length > 0 ? nonLive : articles;
  return pool.slice().sort((a, b) => {
    const aScore = (a.sources?.length ?? 0) * 2 + topicMatchScore(a.headline ?? '', topicTitle);
    const bScore = (b.sources?.length ?? 0) * 2 + topicMatchScore(b.headline ?? '', topicTitle);
    return bScore - aScore;
  })[0];
}


function parseServerFeed(items: ApiItem[]): FeedItem[] {
  const out: FeedItem[] = [];
  for (const it of items) {
    if (it.type === 'cluster' && Array.isArray(it.articles) && it.articles.length > 0) {
      const topicTitle = String((it as any).topicTitle ?? '');
      const sources = dedupeSources(it.articles.flatMap(a => a.sources ?? []));

      const primary = pickPrimary(it.articles, topicTitle);

      out.push({ primary, allStories: it.articles, sources });
    } else {
      const s = it as unknown as Story;
      // Single articles: skip live blogs only.
      if (s?.headline && !LIVE_BLOG_RE.test(s.headline)) {
        out.push({ primary: s, allStories: [s], sources: dedupeSources(s.sources ?? []) });
      }
    }
  }
  return out;
}

// Fact-highlighting for card bullets: **bold** segments from the deep-dive
// TL;DR (key entities + figures) and plain numbers/money/percentages render
// in the card's accent colour so facts pop.
const FACT_SPLIT_RE = /(\$[\d,.]+\s?(?:billion|million|trillion|crore|lakh|[BMKTbmkt]\b)?|\d[\d,.]*\s?(?:billion|million|trillion|crore|lakh|percent|%|bps)|\d[\d,.]*)/g;
function FactText({ text, color, style, numberOfLines }: { text: string; color: string; style?: object; numberOfLines?: number }) {
  const boldParts = text.split(/\*\*([^*]+)\*\*/g);
  return (
    <Text style={style} numberOfLines={numberOfLines}>
      {boldParts.map((seg, i) => i % 2 === 1
        ? <Text key={i} style={{ color, fontWeight: '700' }}>{seg}</Text>
        : seg.split(FACT_SPLIT_RE).map((s2, j) => j % 2 === 1
            ? <Text key={`${i}-${j}`} style={{ color, fontWeight: '700' }}>{s2}</Text>
            : <Text key={`${i}-${j}`}>{s2}</Text>))}
    </Text>
  );
}

function splitToBullets(text: string, count = 4): string[] {
  const clean = text.replace(/\.{2,}$/, '').trim();
  // story.summary is already a ~25-word backend-capped (clampWords25) blob —
  // re-truncating to 13 words here cut an already-short summary down to
  // barely half, ending every fallback bullet in a jarring "…" mid-thought.
  // 35 comfortably holds the full backend summary uncut; still guards
  // against a pathologically long single "sentence".
  const cap = (s: string) => { const w = s.trim().split(/\s+/); return w.length > 35 ? w.slice(0, 35).join(' ') + '…' : s.trim(); };
  let parts = clean.split(/(?<=[.!?])\s+/).filter(s => s.trim().length > 30);
  if (parts.length >= 2) return parts.slice(0, count).map(cap);
  parts = clean.split(/\s+[–—;]\s+/).filter(s => s.trim().length > 30);
  if (parts.length >= 2) return parts.slice(0, count).map(cap);
  return clean.length > 10 ? [cap(clean)] : [];
}

// Importance x decay (utils/importance.ts, same as the server): wide,
// well-sourced stories hold their place for days; one-outlet items fade fast.
function rankFeedItems(items: FeedItem[]): FeedItem[] {
  if (items.length === 0) return items;
  return items
    .map(it => {
      // Age of the cluster = its newest report. primary is chosen by headline
      // match and can be days older, which sank live stories.
      const newestMs = it.allStories.reduce((m, s) => {
        const t = Date.parse(s.publishedAt ?? '');
        return Number.isFinite(t) && t > m ? t : m;
      }, Date.parse(it.primary.publishedAt ?? '') || 0);
      const hoursOld = Math.max(0, (Date.now() - newestMs) / 3_600_000);
      const names = it.sources.map(s => s.name ?? '');
      const breadth = storyBreadth(names.length, it.allStories.length);
      const decay = importanceDecay(breadth, hoursOld);
      const entityBoost = entityBoostScore(it.primary.headline ?? '', it.primary.aiSummary ?? it.primary.summary ?? '') * decay * 0.25;
      const score = importanceDecayScore(names, it.allStories.length, hoursOld) + entityBoost;
      return { item: it, score };
    })
    .sort((a, b) => b.score - a.score)
    .map(x => x.item);
}

function timeAgo(iso: string): string {
  if (!iso) return '';
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 60) return `${mins}M AGO`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}H AGO`;
  return `${Math.round(hrs / 24)}D AGO`;
}
function timeAbs(iso: string): string {
  try { return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); }
  catch { return ''; }
}

// ── Cache helpers ───────────────────────────────────────────────────────────
async function readDeepDiveCache(id: string, depth = 'standard'): Promise<DeepDiveData | null> {
  try {
    const raw = await AsyncStorage.getItem(CACHE_PREFIX + depth + ':' + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Date.now() - parsed.at > CACHE_TTL_MS) return null;
    return parsed;
  } catch { return null; }
}
async function writeDeepDiveCache(id: string, data: DeepDiveData, depth = 'standard') {
  try { await AsyncStorage.setItem(CACHE_PREFIX + depth + ':' + id, JSON.stringify({ ...data, at: Date.now() })); } catch {}
}
// Ignores TTL — last-resort fallback when backend is down or quota exhausted.
async function readStaleDiveCache(id: string): Promise<DeepDiveData | null> {
  for (const depth of ['standard', 'quick', 'deep']) {
    try {
      const raw = await AsyncStorage.getItem(CACHE_PREFIX + depth + ':' + id);
      if (raw) return JSON.parse(raw);
    } catch {}
  }
  return null;
}
function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
function buildSyntheticFallbackRN(_stories: Story[], lead: Story): DeepDiveData {
  // LEAD story only. The cluster's other stories can be different events
  // (theme rails like "IPO"), and stitching their summaries read as one
  // incoherent multi-topic "story".
  const summary = decodeEntities((lead.aiSummary || lead.summary || '').trim());
  return {
    narrative: summary || lead.headline,
    tldr: summary ? [summary] : [lead.headline],
    insight: lead.headline,
    keyMetrics: [], questions: [], tags: [], keyPeople: [], keyCompanies: [], topics: [],
    degraded: true,
  };
}

// ── Main Screen ─────────────────────────────────────────────────────────────
// Big cards, each with its picture and up to 5 AI points prepared on the
// server ahead of time (utils/aiFeedStore). Same tabs as the main feed. Every
// tab is prefetched at app start and kept on disk, so the feed opens on ready
// cards. A card the server has not finished yet shows its summary instead of
// a spinner. Tap a card for the full Deep Dive.
const AI_TAB_KEY = '@aifeed_tab_v1';
// Reading spot per tab, so leaving the AI Feed (an article, another tab, the
// app in the background) and coming back lands where you were. Kept on disk
// for 30 minutes in case Android recreates the screen.
const AI_SCROLL_KEY = '@aifeed_scroll_v1';
const scrollPos: Record<string, { y: number; at: number }> = {};
let scrollPosLoaded = false;
function saveScrollPos() { AsyncStorage.setItem(AI_SCROLL_KEY, JSON.stringify(scrollPos)).catch(() => {}); }
async function loadScrollPos() {
  if (scrollPosLoaded) return;
  scrollPosLoaded = true;
  try {
    const raw = await AsyncStorage.getItem(AI_SCROLL_KEY);
    const v = raw ? JSON.parse(raw) as typeof scrollPos : {};
    for (const [k, e] of Object.entries(v)) if (e && Date.now() - e.at < 30 * 60_000 && !scrollPos[k]) scrollPos[k] = e;
  } catch {}
}

function agoShort(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

export default function AIFeedScreen() {
  const insets = useSafeAreaInsets();
  const { width: hookW } = useWindowDimensions();
  // onLayout is the only reliable resize signal on Samsung foldables.
  const [measuredW, setMeasuredW] = useState<number | null>(null);
  const onRootLayout = useCallback((e: { nativeEvent: { layout: { width: number } } }) => {
    const w = e.nativeEvent.layout.width;
    if (w > 0) setMeasuredW(w);
  }, []);
  const screenW = measuredW ?? hookW;
  // Wide screens (unfolded): one centred column, not a stretched card.
  const cardW = Math.min(screenW - 24, 620);

  const { hiddenTopics } = useSettings();
  const { activeSources } = useSource();
  const tabs = useMemo(
    () => AI_TABS.filter(t => t.topic === 'myspace' || !hiddenTopics.includes(t.topic)),
    [hiddenTopics],
  );
  const [topic, setTopicState] = useState<AiTopic>('breaking');
  const topicRef = useRef<AiTopic>('breaking');
  topicRef.current = topic;
  const [entry, setEntry] = useState(() => getAiCards('breaking'));
  const [loading, setLoading] = useState(!getAiCards('breaking'));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openedItem, setOpenedItemState] = useState<FeedItem | null>(null);
  const [itemHistory, setItemHistory] = useState<FeedItem[]>([]);
  const listRef = useRef<FlatList<AiCard> | null>(null);
  // Offset to go back to once the list has enough content for it.
  const pendingY = useRef(0);
  const curY = useRef(0);
  const restoreScroll = useCallback((t: AiTopic) => {
    const y = scrollPos[t]?.y ?? 0;
    pendingY.current = y;
    curY.current = y;
    listRef.current?.scrollToOffset({ offset: y, animated: false });
    // Fewer cards than before: stop waiting and let scrolling record again.
    setTimeout(() => { if (pendingY.current === y) pendingY.current = 0; }, 2000);
  }, []);
  const onListContentSize = useCallback((_w: number, h: number) => {
    const y = pendingY.current;
    if (y > 0 && h > y) { listRef.current?.scrollToOffset({ offset: y, animated: false }); pendingY.current = 0; }
  }, []);
  const retryRef = useRef<{ topic: AiTopic | null; tries: number; timer: ReturnType<typeof setTimeout> | null }>({ topic: null, tries: 0, timer: null });

  const setOpenedItem = useCallback((item: FeedItem | null) => {
    setOpenedItemState(item);
    if (!item) { setItemHistory([]); return; }
    const a = item.primary;
    trackAiUsage('deepDive').catch(() => {});
    trackArticleRead(a.sources?.[0]?.name ?? '', (a as { category?: string }).category).catch(() => {});
    trackDeepDive(a);
  }, []);

  // Points the server is still preparing: look again shortly (twice at most).
  const scheduleRetry = useCallback((t: AiTopic, cards: AiCard[]) => {
    const st = retryRef.current;
    if (st.topic !== t) { if (st.timer) clearTimeout(st.timer); st.timer = null; st.topic = t; st.tries = 0; }
    if (st.timer || st.tries >= 2 || missingPointsTop(cards) < 3) return;
    st.tries += 1;
    st.timer = setTimeout(() => {
      st.timer = null;
      if (topicRef.current !== t) return;
      refreshAiTab(t).catch(() => {});
    }, 45_000);
  }, []);
  useEffect(() => () => { if (retryRef.current.timer) clearTimeout(retryRef.current.timer); }, []);

  const load = useCallback(async (t: AiTopic, mode: 'initial' | 'refresh' | 'silent') => {
    if (mode === 'initial') setLoading(true);
    if (mode === 'refresh') setRefreshing(true);
    try {
      const cards = await refreshAiTab(t);
      if (topicRef.current === t) { setEntry(getAiCards(t)); setError(null); }
      scheduleRetry(t, cards);
    } catch (e) {
      if (topicRef.current === t && !getAiCards(t)) setError(String(e instanceof Error ? e.message : e));
    } finally {
      if (mode === 'initial') setLoading(false);
      if (mode === 'refresh') setRefreshing(false);
    }
  }, [scheduleRetry]);

  const showTopic = useCallback((t: AiTopic, scrollTop: boolean) => {
    topicRef.current = t;
    setTopicState(t);
    const cached = getAiCards(t);
    setEntry(cached);
    setError(null);
    setLoading(!cached);
    if (scrollTop) restoreScroll(t);
    if (!cached) load(t, 'initial');
    else if (Date.now() - cached.at > 5 * 60_000) load(t, 'silent');
    else scheduleRetry(t, cached.cards);
  }, [load, scheduleRetry, restoreScroll]);

  // Mount: restore disk cache, start the all-tab prefetch, open the last tab.
  useEffect(() => {
    let alive = true;
    (async () => {
      await Promise.all([restoreAiFeed(), loadScrollPos()]);
      let saved: AiTopic = 'breaking';
      try {
        const raw = await AsyncStorage.getItem(AI_TAB_KEY);
        if (raw && AI_TABS.some(t => t.topic === raw)) saved = raw as AiTopic;
      } catch {}
      if (!alive) return;
      showTopic(saved, false);
      restoreScroll(saved);
      prefetchAllAiTabs();
    })();
    return () => { alive = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Store updates (prefetch, retries) land on screen without a reload.
  useEffect(() => subscribeAiFeed((t) => {
    if (t !== topicRef.current) return;
    const e = getAiCards(t);
    if (e) { setEntry(e); setLoading(false); setError(null); }
  }), []);

  const pickTopic = useCallback((t: AiTopic) => {
    if (t === topicRef.current) {
      scrollPos[t] = { y: 0, at: Date.now() };
      listRef.current?.scrollToOffset({ offset: 0, animated: true });
      return;
    }
    AsyncStorage.setItem(AI_TAB_KEY, t).catch(() => {});
    showTopic(t, true);
  }, [showTopic]);

  // A tab hidden in Customize while it was open: fall back to the first tab.
  useEffect(() => {
    if (!tabs.some(t => t.topic === topic)) pickTopic(tabs[0]?.topic ?? 'breaking');
  }, [tabs, topic, pickTopic]);

  // Tap the AI Feed tab while on it: close any Deep Dive, back to the top.
  const navigation = useNavigation();
  useFocusEffect(useCallback(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parent = (navigation as any).getParent?.();
    if (!parent) return;
    const unsub = parent.addListener('tabPress', () => {
      setOpenedItemState(null);
      setItemHistory([]);
      scrollPos[topicRef.current] = { y: 0, at: Date.now() };
      listRef.current?.scrollToOffset({ offset: 0, animated: true });
    });
    return unsub;
  }, [navigation]));

  // Back on this screen: if the list lost its place, return to it; on leave,
  // write the spot to disk.
  useFocusEffect(useCallback(() => {
    const t = topicRef.current;
    const y = scrollPos[t]?.y ?? 0;
    if (y > 0 && curY.current < 5) restoreScroll(t);
    return () => { saveScrollPos(); };
  }, [restoreScroll]));

    // Auto-hide tab bar on scroll; restore on blur.
  const { onScroll: onScrollHide, restore: restoreTabBar } = useTabBarAutoHide();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const onListScroll = useCallback((e: any) => {
    const y = e?.nativeEvent?.contentOffset?.y ?? 0;
    curY.current = y;
    if (pendingY.current === 0) scrollPos[topicRef.current] = { y, at: Date.now() };
    onScrollHide(e);
  }, [onScrollHide]);
  useFocusEffect(useCallback(() => {
    restoreTabBar();
    return () => { restoreTabBar(); };
  }, [restoreTabBar]));

  // Push tap (written by App.tsx) opens that story's Deep Dive.
  const checkPendingOpen = useCallback(() => {
    AsyncStorage.getItem('@aifeed_pending_open').then(raw => {
      if (!raw) return;
      try {
        const a = JSON.parse(raw) as { id: string; headline: string; summary: string; imageUrl: string; url: string; source: string; publishedAt: string; at: number };
        if (Date.now() - a.at <= 5 * 60_000) {
          const story = { id: a.id, headline: a.headline, summary: a.summary, imageUrl: a.imageUrl, publishedAt: a.publishedAt, sources: a.url ? [{ name: a.source, url: a.url }] : [] } as Story;
          setOpenedItem({ primary: story, allStories: [story], sources: a.url ? [{ name: a.source, url: a.url }] : [] });
        }
      } catch {}
      AsyncStorage.removeItem('@aifeed_pending_open').catch(() => {});
    }).catch(() => {});
  }, [setOpenedItem]);
  useFocusEffect(useCallback(() => { checkPendingOpen(); }, [checkPendingOpen]));
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') { saveScrollPos(); return; }
      checkPendingOpen();
      const e = getAiCards(topicRef.current);
      if (e && Date.now() - e.at > 10 * 60_000) load(topicRef.current, 'silent');
    });
    return () => sub.remove();
  }, [checkPendingOpen, load]);

  const cards = useMemo(
    () => (entry?.cards ?? []).filter(c => activeSources[c.primary.sources?.[0]?.name ?? ''] !== false),
    [entry, activeSources],
  );
  const tabMeta = AI_TABS.find(t => t.topic === topic) ?? AI_TABS[1];
  const colorFor = useCallback((c: AiCard) => (AI_TABS.find(t => t.topic === c.category)?.color ?? tabMeta.color), [tabMeta.color]);

  // Tapping a card opens the article itself, same screen as the main feed;
  // the Deep dive button opens the AI deep dive.
  const openArticle = useCallback((c: AiCard) => {
    const s = c.primary;
    trackArticleOpen(s);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (navigation as any).navigate('Article', {
      id: s.id,
      url: s.sources?.[0]?.url ?? '',
      image: c.imageUrl || s.imageUrl || '',
      headline: s.headline,
      summary: c.summary || s.aiSummary || s.summary || '',
      source: s.sources?.[0]?.name ?? '',
      publishedAt: s.publishedAt,
      dominantColor: getArticleColor(s.id || s.headline),
      sources: JSON.stringify(s.sources ?? []), // the lead's own outlets: the Article list shows this headline for each
      allStories: JSON.stringify(c.allStories.slice(0, 30)),
      sourceBias: s.sourceBias,
    });
  }, [navigation]);

  const renderCard = useCallback(({ item }: { item: AiCard }) => (
    <BigCard card={item} width={cardW} accent={colorFor(item)}
      onOpen={() => openArticle(item)} onDeepDive={() => setOpenedItem(item)} />
  ), [cardW, colorFor, setOpenedItem, openArticle]);

  return (
    <View style={styles.container} onLayout={onRootLayout}>
      <AiHeader topInset={insets.top} tabs={tabs} active={topic} onPick={pickTopic} />
      {loading && cards.length === 0 ? (
        <BigCardSkeleton width={cardW} />
      ) : error && cards.length === 0 ? (
        <View style={styles.centered}>
          <Ionicons name="cloud-offline-outline" size={28} color="#444" />
          <Text style={styles.errorText}>{error}</Text>
          <Pressable onPress={() => load(topic, 'initial')} style={styles.retryBtn}>
            <Text style={styles.retryText}>RETRY</Text>
          </Pressable>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={cards}
          keyExtractor={c => c.key}
          renderItem={renderCard}
          contentContainerStyle={{ alignItems: 'center', paddingTop: 6, paddingBottom: insets.bottom + 110, gap: 18 }}
          showsVerticalScrollIndicator={false}
          onScroll={onListScroll}
          onContentSizeChange={onListContentSize}
          scrollEventThrottle={16}
          initialNumToRender={3}
          windowSize={7}
          removeClippedSubviews={Platform.OS === 'android'}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => load(topic, 'refresh')} tintColor={tabMeta.color} colors={[tabMeta.color]} />
          }
          ListEmptyComponent={
            <View style={[styles.centered, { paddingTop: 80 }]}>
              <Text style={{ color: '#777', fontSize: 14 }}>No stories here right now. Pull down to refresh.</Text>
            </View>
          }
          ListFooterComponent={cards.length > 0 ? (
            <View style={{ alignItems: 'center', paddingVertical: 24 }}>
              <Text style={{ color: '#555', fontSize: 12 }}>You're all caught up</Text>
            </View>
          ) : null}
        />
      )}

      {openedItem && (
        <DeepDiveOverlay
          key={openedItem.primary.id}
          item={openedItem}
          onClose={() => {
            if (itemHistory.length > 0) {
              const prev = itemHistory[itemHistory.length - 1];
              setItemHistory(h => h.slice(0, -1));
              setOpenedItemState(prev);
            } else {
              setOpenedItem(null);
            }
          }}
          onOpenRelated={(s) => {
            if (openedItem) setItemHistory(h => [...h, openedItem]);
            setOpenedItem({ primary: s, allStories: [s], sources: dedupeSources(s.sources ?? []) });
          }}
        />
      )}
    </View>
  );
}

// ── Header: title + the main feed's tabs ───────────────────────────────────
function AiHeader({ topInset, tabs, active, onPick }: {
  topInset: number;
  tabs: readonly typeof AI_TABS[number][];
  active: AiTopic;
  onPick: (t: AiTopic) => void;
}) {
  return (
    <View style={{ paddingTop: topInset + 8, paddingBottom: 6, backgroundColor: '#050507' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 16, marginBottom: 8 }}>
        <Ionicons name="sparkles" size={18} color={VIOLET} />
        <Text style={{ color: '#fff', fontSize: 24, fontWeight: '800', letterSpacing: -0.3 }}>AI Feed</Text>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 16, gap: 8, flexDirection: 'row', alignItems: 'center', height: 44 }}
      >
        {tabs.map(t => {
          const on = t.topic === active;
          return (
            <Pressable
              key={t.topic}
              onPress={() => onPick(t.topic)}
              style={{
                flexDirection: 'row', alignItems: 'center', gap: 5,
                paddingHorizontal: 13, paddingVertical: 7, borderRadius: 20,
                backgroundColor: on ? '#FFFFFF' : 'rgba(255,255,255,0.06)',
                borderWidth: 1,
                borderColor: on ? 'transparent' : 'rgba(255,255,255,0.12)',
              }}
            >
              <Ionicons name={t.icon} size={13} color={on ? '#000000' : 'rgba(255,255,255,0.45)'} />
              <Text style={{ color: on ? '#000000' : 'rgba(255,255,255,0.55)', fontSize: 13, fontWeight: '700', letterSpacing: 0.2 }}>
                {t.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

// ── Big card: picture, headline, AI points ─────────────────────────────────
const BigCard = React.memo(function BigCard({ card, width, accent, onOpen, onDeepDive }: {
  card: AiCard; width: number; accent: string; onOpen: () => void; onDeepDive: () => void;
}) {
  const story = card.primary;
  const imgH = Math.round(Math.min(width * 0.6, 340));
  // Try each same-story picture in turn before the no-image fallback.
  const imgs = card.images?.length ? card.images : (card.imageUrl ? [card.imageUrl] : []);
  const [imgIdx, setImgIdx] = useState(0);
  const imgUri = imgs[imgIdx];
  const dominant = useMemo(() => getArticleColor(story.id || story.headline), [story.id, story.headline]);
  const lead = story.sources?.[0]?.name ?? card.sources[0]?.name ?? '';
  const more = Math.max(0, card.sources.length - 1);
  const url = story.sources?.[0]?.url ?? '';
  const headline = decodeEntities(story.headline ?? '');
  const kicker = card.kicker && card.kicker.toLowerCase() !== lead.toLowerCase() ? card.kicker : '';
  return (
    <Pressable onPress={onOpen} style={({ pressed }) => [bigStyles.card, { width, opacity: pressed ? 0.92 : 1 }]}>
      <View style={{ width: '100%', height: imgH, backgroundColor: '#0b0b12' }}>
        {imgUri ? (
          <Image
            source={{ uri: imgUri }}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
            transition={200}
            cachePolicy="memory-disk"
            recyclingKey={`${card.key}:${imgIdx}`}
            onError={() => setImgIdx(i => i + 1)}
          />
        ) : (
          <NoImageFallback dominant={dominant} accent={lighten(dominant, 0.55)} />
        )}
        <LinearGradient
          colors={['transparent', 'rgba(0,0,0,0.75)']}
          locations={[0.5, 1]}
          style={StyleSheet.absoluteFill}
        />
        <View style={bigStyles.imgFooter}>
          {kicker ? (
            <View style={[bigStyles.kicker, { backgroundColor: accent }]}>
              <Text numberOfLines={1} style={bigStyles.kickerText}>{kicker.toUpperCase()}</Text>
            </View>
          ) : <View />}
          <Text style={bigStyles.ago}>{agoShort(card.newestAt)}</Text>
        </View>
      </View>

      <View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 14 }}>
        <Text style={bigStyles.headline}>{headline}</Text>
        <Text style={bigStyles.meta} numberOfLines={1}>
          {lead}{more > 0 ? `  ·  +${more} ${more === 1 ? 'outlet' : 'outlets'}` : ''}
        </Text>

        {/* Every card: the summary first, then the AI points once ready. */}
        {card.summary ? (
          <Text style={[bigStyles.point, { marginTop: 12, color: 'rgba(255,255,255,0.62)' }]} numberOfLines={card.points ? 3 : 4}>
            {card.summary}
          </Text>
        ) : null}
        {card.points ? (
          <View style={{ marginTop: 12, gap: 10 }}>
            {card.points.map((p, i) => (
              <View key={i} style={{ flexDirection: 'row', gap: 10 }}>
                <View style={[bigStyles.dot, { backgroundColor: accent }]} />
                <FactText text={p} color={lighten(accent, 0.25)} style={bigStyles.point} />
              </View>
            ))}
          </View>
        ) : null}

        <View style={bigStyles.actions}>
          <Pressable hitSlop={6} onPress={onDeepDive} style={[bigStyles.actionBtn, { borderColor: accent + '66' }]}>
            <Ionicons name="sparkles" size={13} color={accent} />
            <Text style={[bigStyles.actionText, { color: accent }]}>Deep dive</Text>
          </Pressable>
          {url ? (
            <Pressable
              hitSlop={6}
              onPress={() => {
                trackArticleRead(lead, card.category).catch(() => {});
                WebBrowser.openBrowserAsync(url).catch(() => {});
              }}
              style={bigStyles.actionBtn}
            >
              <Ionicons name="open-outline" size={13} color="rgba(255,255,255,0.7)" />
              <Text style={bigStyles.actionText}>Read at {lead || 'source'}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
});

function BigCardSkeleton({ width }: { width: number }) {
  const pulse = useRef(new Animated.Value(0.4)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 0.9, duration: 700, useNativeDriver: true }),
      Animated.timing(pulse, { toValue: 0.4, duration: 700, useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [pulse]);
  return (
    <View style={{ alignItems: 'center', paddingTop: 6, gap: 18 }}>
      {[0, 1].map(i => (
        <Animated.View key={i} style={[bigStyles.card, { width, opacity: pulse }]}>
          <View style={{ height: Math.round(Math.min(width * 0.6, 340)), backgroundColor: '#15151d' }} />
          <View style={{ padding: 16, gap: 10 }}>
            <View style={{ height: 20, width: '90%', borderRadius: 6, backgroundColor: '#1c1c26' }} />
            <View style={{ height: 20, width: '60%', borderRadius: 6, backgroundColor: '#1c1c26' }} />
            {[0, 1, 2].map(j => <View key={j} style={{ height: 14, width: '95%', borderRadius: 5, backgroundColor: '#17171f' }} />)}
          </View>
        </Animated.View>
      ))}
    </View>
  );
}

const bigStyles = StyleSheet.create({
  card: {
    borderRadius: 22,
    overflow: 'hidden',
    backgroundColor: '#101017',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.10)',
  },
  imgFooter: {
    position: 'absolute', left: 12, right: 12, bottom: 10,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10,
  },
  kicker: { flexShrink: 1, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8 },
  kickerText: { color: '#000', fontSize: 11, fontWeight: '800', letterSpacing: 0.6 },
  ago: { color: 'rgba(255,255,255,0.85)', fontSize: 12, fontWeight: '600' },
  headline: { color: '#fff', fontSize: 22, lineHeight: 29, fontWeight: '800', letterSpacing: -0.2 },
  meta: { color: 'rgba(255,255,255,0.5)', fontSize: 12.5, fontWeight: '600', marginTop: 6 },
  dot: { width: 6, height: 6, borderRadius: 3, marginTop: 8 },
  point: { flex: 1, color: 'rgba(255,255,255,0.86)', fontSize: 15, lineHeight: 22 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 16, flexWrap: 'wrap' },
  actionBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 12, paddingVertical: 7, borderRadius: 16,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.14)',
  },
  actionText: { color: 'rgba(255,255,255,0.75)', fontSize: 12.5, fontWeight: '700' },
});

// ── Related story card (EARLIER IN STORY) — pre-fetches AI bullets ─────────
function RelatedStoryCard({ s, onPress }: { s: Story; onPress: () => void }) {
  const { deepDiveDepth } = useSettings();
  const [tldrSections, setTldrSections] = useState<TldrSection[] | null>(null);
  const [tldrFlat, setTldrFlat] = useState<string[] | null>(null);
  const srcName = s.sources?.[0]?.name ?? 'Source';

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const body = JSON.stringify({
          url: s.sources?.[0]?.url ?? '',
          headline: s.headline,
          paragraphs: [s.headline + '. ' + (s.summary ?? s.headline)],
          sourceUrls: [s.sources?.[0]?.url].filter(Boolean) as string[],
          depth: deepDiveDepth,
          publishedAt: s.publishedAt,
        });
        const doFetch = () => fetch(DEEPDIVE_API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        let res = await doFetch();
        if (!res.ok && (res.status === 502 || res.status === 503)) {
          await new Promise(r => setTimeout(r, 22000));
          if (cancelled) return;
          res = await doFetch();
        }
        if (!res.ok || cancelled) return;
        const json: DeepDiveData = await res.json();
        if (cancelled) return;
        if (json.tldrSections?.length) setTldrSections(json.tldrSections);
        else if (json.tldr?.length) setTldrFlat(json.tldr.slice(0, 3).map(b => b.replace(/\*\*/g, '')));
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [s.id, deepDiveDepth]);

  return (
    <Pressable onPress={onPress} style={overlayStyles.relatedCard}>
      {s.imageUrl ? (
        <Image source={{ uri: s.imageUrl }} style={overlayStyles.relatedCardImage} contentFit="cover" />
      ) : (
        <View style={overlayStyles.relatedCardImageFallback} />
      )}
      <View style={overlayStyles.relatedCardBody}>
        <Text style={overlayStyles.sourceName}>{srcName.toUpperCase()}</Text>
        <Text numberOfLines={3} style={overlayStyles.relatedCardHeadline}>{s.headline}</Text>

        {/* TLDR — styled like deep dive TLDR card */}
        <View style={{
          backgroundColor: 'rgba(15,15,22,0.6)',
          borderRadius: 12, padding: 12, marginTop: 10,
          borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.07)',
          borderTopWidth: 2, borderTopColor: VIOLET,
        }}>
          {tldrSections ? (
            tldrSections.slice(0, 2).map((section, si) => (
              <View key={si} style={{ marginTop: si > 0 ? 10 : 0, paddingTop: si > 0 ? 10 : 0, borderTopWidth: si > 0 ? StyleSheet.hairlineWidth : 0, borderTopColor: 'rgba(255,255,255,0.07)' }}>
                <Text style={{ color: 'rgba(255,255,255,0.5)', fontSize: 9, fontWeight: '800', letterSpacing: 1.4, marginBottom: 6, textTransform: 'uppercase' }}>
                  {section.heading}
                </Text>
                {section.bullets.slice(0, 2).map((b, i) => (
                  <View key={i} style={{ flexDirection: 'row', gap: 10, paddingVertical: 3, alignItems: 'flex-start' }}>
                    <View style={{ width: 5, height: 5, borderRadius: 3, marginTop: 6, backgroundColor: VIOLET, flexShrink: 0 }} />
                    <Text style={{ flex: 1, color: '#cfcfd8', fontSize: 13, lineHeight: 19 }}>{b.replace(/\*\*/g, '').trim()}</Text>
                  </View>
                ))}
              </View>
            ))
          ) : tldrFlat ? (
            tldrFlat.map((b, i) => (
              <View key={i} style={{ flexDirection: 'row', gap: 10, paddingVertical: 3, alignItems: 'flex-start' }}>
                <View style={{ width: 5, height: 5, borderRadius: 3, marginTop: 6, backgroundColor: VIOLET, flexShrink: 0 }} />
                <Text style={{ flex: 1, color: '#cfcfd8', fontSize: 13, lineHeight: 19 }}>{b.trim()}</Text>
              </View>
            ))
          ) : (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Ionicons name="sparkles" size={10} color={VIOLET} />
              <Text style={{ color: VIOLET, fontSize: 10, opacity: 0.7 }}>Loading AI summary…</Text>
            </View>
          )}
        </View>

        <Text style={overlayStyles.relatedCardCta}>DEEP DIVE ›</Text>
      </View>
    </Pressable>
  );
}

// ── Deep Dive Overlay ──────────────────────────────────────────────────────
function DeepDiveOverlay({ item, restored, onClose, onOpenRelated }: { item: FeedItem; restored?: boolean; onClose: () => void; onOpenRelated?: (s: Story) => void }) {
  const story = item.primary;
  // Customize → Deep Dive section toggles + depth + global font size.
  const { showDeepDiveEntities, showDeepDiveCurious, deepDiveDepth, fontSize: globalFontSize } = useSettings();
  // Scale Deep Dive body text by the user's Article font size. Headers and
  // labels stay branded sizes; only reading content scales.
  const ddScale = globalFontSize === 'Small' ? 0.88
    : globalFontSize === 'Large' ? 1.12
    : globalFontSize === 'XLarge' ? 1.24
    : 1; // Medium
  const dominant = useMemo(() => getArticleColor(story.id || story.headline), [story.id, story.headline]);
  const accent = useMemo(() => lighten(dominant, 0.55), [dominant]);
  const sourceName = item.sources[0]?.name ?? story.sources?.[0]?.name ?? 'Unknown';
  const extraSources = Math.max(0, item.sources.length - 1);
  const insets = useSafeAreaInsets();
  const [data, setData] = useState<DeepDiveData | null>(null);
  const [stage, setStage] = useState<'generating' | 'done' | 'error'>('generating');
  const [error, setError] = useState<string | null>(null);
  const [showColdHint, setShowColdHint] = useState(false);
  const [following, setFollowing] = useState(() => isFollowing(story.id));
  const [reloadKey, setReloadKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

const SOURCE_COVERAGE_RE = /no other sources? (were|was) provided|only one (source|article)|no sources? (were|was) provided|single (source|article)|The article from \S+ highlights/i;
function isSourcePara(p: string): boolean { return SOURCE_COVERAGE_RE.test(p); }

function dedupeMetrics(items: string[]): string[] {
  const sig = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w.length > 3);
  const out: string[] = [];
  for (const item of items) {
    const ws = new Set(sig(item));
    const isDupe = out.some(ex => {
      const exWs = new Set(sig(ex));
      const shared = [...ws].filter(w => exWs.has(w)).length;
      return shared / Math.min(ws.size, exWs.size) > 0.6;
    });
    if (!isDupe) out.push(item);
  }
  return out;
}

  const metrics = useMemo(() => {
    if (!data) return [];
    if (data.keyMetrics && data.keyMetrics.length > 0) return dedupeMetrics(data.keyMetrics).slice(0, 5);
    const pool = [
      ...(data.tldr ?? []),
      ...(data.tldrSections?.flatMap(s => s.bullets) ?? []),
      data.narrative ?? '',
    ].join(' ');
    return extractMetrics(pool);
  }, [data]);

  const reload = useCallback(() => {
    setError(null);
    setShowColdHint(false);
    setStage('generating');
    setReloadKey(k => k + 1);
  }, []);

  // Swipe-down-to-close: track drag only when scroll is at top. Ported from
  // web (web/src/screens/AIFeedScreen.tsx) — native previously only had
  // pull-to-retry in the error state via RefreshControl, no drag-dismiss.
  const scrollYRef = useRef(0);
  const [dragY, setDragY] = useState(0);
  const dragYRef = useRef(0);
  const draggingRef = useRef(false);
  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (_evt, g) =>
      scrollYRef.current <= 0 && g.dy > 8 && Math.abs(g.dy) > Math.abs(g.dx),
    onPanResponderGrant: () => { draggingRef.current = true; },
    onPanResponderMove: (_evt, g) => {
      if (g.dy > 0) { dragYRef.current = g.dy; setDragY(g.dy); }
    },
    onPanResponderRelease: () => {
      draggingRef.current = false;
      if (dragYRef.current > 130) {
        // On a failed Deep Dive, pull-down RETRIES instead of closing.
        if (stage === 'error') { setDragY(0); dragYRef.current = 0; reload(); }
        else onClose();
      } else { setDragY(0); dragYRef.current = 0; }
    },
    onPanResponderTerminate: () => { draggingRef.current = false; setDragY(0); dragYRef.current = 0; },
  }), [stage, onClose, reload]);
  const dragOpacity = stage === 'error' ? 1 : Math.max(0, 1 - dragY / 500);
  const dragScale = stage === 'error' ? 1 : Math.max(0.92, 1 - dragY / 1800);

  // Android back closes overlay
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { onClose(); return true; });
    return () => sub.remove();
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setError(null);
        // Check cache first (skip on manual retry so we force a fresh call).
        if (reloadKey === 0) {
          const cached = await readDeepDiveCache(story.id, deepDiveDepth);
          if (cached && !cancelled) { setData(cached); setStage('done'); return; }
        }
        setStage('generating');
        const paragraphs = [
          story.headline + '. ' + (story.summary ?? story.headline),
        ];
        const ctrl = new AbortController();
        // Budget covers up to 2 cold-start retries (15s + 30s wait) plus real
        // generation time on each attempt — the old 95s ceiling could fire
        // mid-retry-wait and silently poison every subsequent doFetch() call
        // on this same aborted signal.
        const t = setTimeout(() => ctrl.abort(), 180000);
        const fetchBody = JSON.stringify({
          url: story.sources?.[0]?.url ?? '',
          headline: story.headline,
          paragraphs,
          sourceUrls: (item.sources ?? []).map(s => s.url).filter(Boolean),
          depth: deepDiveDepth,
          publishedAt: story.publishedAt,
          systemPrompt: DEEPDIVE_SYSTEM_PROMPT,
        });
        const doFetch = () => fetch(DEEPDIVE_API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: fetchBody,
          signal: ctrl.signal,
        });
        let dd: Response;
        try {
          dd = await doFetch();
          // Retry on 502/503 (cold start) and 429 (rate limit / quota exhausted).
          for (const waitMs of [15000, 30000]) {
            if (dd.ok || (dd.status !== 502 && dd.status !== 503 && dd.status !== 429)) break;
            await new Promise(r => setTimeout(r, dd.status === 429 ? 8000 : waitMs));
            if (cancelled) return;
            dd = await doFetch();
          }
        } finally { clearTimeout(t); }
        if (!dd.ok) throw new Error(`Deep Dive ${dd.status}`);
        const json: DeepDiveData = await dd.json();
        if (cancelled) return;
        setData(json);
        if (!json.degraded) await writeDeepDiveCache(story.id, json, deepDiveDepth); // never cache the non-AI fallback
        setStage('done');
      } catch (e) {
        if (cancelled) return;
        // Prefer stale cache over error screen — yesterday's AI beats nothing.
        const stale = await readStaleDiveCache(story.id);
        if (stale) { setData({ ...stale, degraded: true }); setStage('done'); return; }
        // Last resort: stitch together raw article summaries already on device.
        setData(buildSyntheticFallbackRN(item.allStories, story));
        setStage('done');
      } finally {
        if (!cancelled) setRefreshing(false);
      }
    })();
    return () => { cancelled = true; };
    // Bug fix H: gate on story.id only. story.id is stable per cluster and
    // every other field is derived from the same item — refiring on prop
    // reference change wastes a 25s API call. reloadKey added so manual
    // retry re-runs the fetch.
  }, [story.id, reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (stage !== 'generating') { setShowColdHint(false); return; }
    const t = setTimeout(() => setShowColdHint(true), 15000);
    return () => clearTimeout(t);
  }, [stage]);

  return (
    <Modal visible animationType={restored ? 'none' : 'slide'} onRequestClose={onClose} statusBarTranslucent>
      <View
        style={{
          flex: 1, backgroundColor: '#050507',
          transform: [{ translateY: dragY }, { scale: dragScale }],
          opacity: dragOpacity,
          borderRadius: dragY > 8 ? 24 : 0,
          overflow: dragY > 8 ? 'hidden' : 'visible',
        }}
        {...panResponder.panHandlers}
      >
        {/* No top SafeAreaView — image goes edge-to-edge under status bar. */}
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: insets.bottom + 60 }} showsVerticalScrollIndicator={false}
          onScroll={e => { scrollYRef.current = e.nativeEvent.contentOffset.y; }}
          scrollEventThrottle={16}
          scrollEnabled={dragY === 0}
          refreshControl={stage === 'error'
            ? <RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); reload(); }} tintColor={accent} colors={[accent]} />
            : undefined}
        >
          {/* Hero — starts at y=0, behind status bar */}
          <View style={{ height: 360, position: 'relative', backgroundColor: dominant, overflow: 'hidden' }}>
            {story.imageUrl ? (
              <DDHero uri={story.imageUrl} />
            ) : (
              <NoImageFallback dominant={dominant} accent={accent} source={sourceName} url={story.sources?.[0]?.url} />
            )}
            <LinearGradient
              colors={['rgba(0,0,0,0.35)', 'transparent', 'transparent', 'rgba(5,5,7,0.7)', '#050507']}
              locations={[0, 0.25, 0.55, 0.88, 1]}
              style={StyleSheet.absoluteFill}
            />
              {data && data.tags.length > 0 && (
                <View style={overlayStyles.heroTags}>
                  {data.tags.slice(0, 4).map(t => (
                    <View key={t} style={overlayStyles.tagChip}>
                      <Text style={overlayStyles.tagChipText}>{t}</Text>
                    </View>
                  ))}
                </View>
              )}
            </View>

            <View style={overlayStyles.body}>
              {/* Headline */}
              <Text style={overlayStyles.headline}>{story.headline}</Text>

              {/* Meta */}
              <View style={overlayStyles.metaRow}>
                <Text style={[overlayStyles.metaText, { color: accent }]}>{sourceName.toUpperCase()}</Text>
                {extraSources > 0 && (
                  <View style={overlayStyles.sourceCountPill}>
                    <Text style={overlayStyles.sourceCountText}>+{extraSources} {extraSources === 1 ? 'SOURCE' : 'SOURCES'}</Text>
                  </View>
                )}
                <Text style={[overlayStyles.metaText, { color: 'rgba(255,255,255,0.3)' }]}>·</Text>
                <Text style={[overlayStyles.metaText, { color: accent }]}>{timeAgo(story.publishedAt)}</Text>
              </View>

              {stage === 'generating' ? (
                <InlineLoader showColdHint={showColdHint} />
              ) : stage === 'error' ? (
                <InlineError text={error || 'Failed'} onRetry={reload} accent={accent} />
              ) : data ? (
                <>
                  {/* TL;DR — grouped sections if AI emitted them, else flat fallback */}
                  {((data.tldrSections && data.tldrSections.length > 0) || data.tldr.length > 0) && (
                    <Stagger delay={0}><View style={[overlayStyles.card, { borderTopColor: VIOLET, borderTopWidth: 2 }]}>
                      <View style={overlayStyles.labelDivider} />
                      {data.tldrSections && data.tldrSections.length > 0 ? (
                        data.tldrSections.map((section, si) => (
                          <View key={si} style={{ marginTop: si > 0 ? 20 : 0, paddingTop: si > 0 ? 16 : 0, borderTopWidth: si > 0 ? StyleSheet.hairlineWidth : 0, borderTopColor: 'rgba(255,255,255,0.08)' }}>
                            <Text style={{ color: 'rgba(255,255,255,0.55)', fontSize: 10, fontWeight: '800', letterSpacing: 1.4, marginBottom: 8, textTransform: 'uppercase' }}>
                              {section.heading}
                            </Text>
                            {section.bullets.map((b, i) => (
                              <View key={i} style={overlayStyles.bulletRow}>
                                <View style={overlayStyles.bulletDot} />
                                <Text style={[overlayStyles.bulletText, { fontSize: 15.5 * ddScale, lineHeight: 25 * ddScale }]}>
                                  {renderHighlighted(b, allTags(data))}
                                </Text>
                              </View>
                            ))}
                          </View>
                        ))
                      ) : (
                        data.tldr.map((b, i) => (
                          <View key={i} style={overlayStyles.bulletRow}>
                            <View style={overlayStyles.bulletDot} />
                            <Text style={overlayStyles.bulletText}>
                              {renderHighlighted(b, allTags(data))}
                            </Text>
                          </View>
                        ))
                      )}
                    </View></Stagger>
                  )}

                  {/* Key Insight (gold) */}
                  {data.insight && (
                    <Stagger delay={80}><View style={overlayStyles.insightCard}>
                      <View style={overlayStyles.insightBar} />
                      <Text style={overlayStyles.insightLabel}>KEY INSIGHT</Text>
                      <Text style={[overlayStyles.insightText, { fontSize: 15.5 * ddScale, lineHeight: 24 * ddScale }]}>{data.insight.replace(/\*\*/g, '')}</Text>
                    </View></Stagger>
                  )}

                  {/* Key Quote */}
                  {data.quote && data.quote.text && (
                    <Stagger delay={100}><View style={overlayStyles.quoteCard}>
                      <View style={overlayStyles.quoteBar} />
                      <Text style={overlayStyles.quoteLabel}>KEY QUOTE</Text>
                      <Text style={[overlayStyles.quoteText, { fontSize: 15 * ddScale, lineHeight: 24 * ddScale }]}>
                        &ldquo;{data.quote.text}&rdquo;
                      </Text>
                      {data.quote.by ? (
                        <Text style={[overlayStyles.quoteAttr, { fontSize: 12 * ddScale }]}>— {data.quote.by}</Text>
                      ) : null}
                    </View></Stagger>
                  )}

                  {/* Key Metrics */}
                  {metrics.length > 0 && (
                    <Stagger delay={120}><View style={[overlayStyles.card, { borderTopColor: '#4A90D9', borderTopWidth: 2 }]}>
                      <View style={overlayStyles.sectionLabelRow}>
                        <Text style={[overlayStyles.sectionLabel, { color: '#4A90D9' }]}>KEY METRICS</Text>
                        <View style={[overlayStyles.labelDivider, { backgroundColor: 'rgba(74,144,217,0.2)' }]} />
                      </View>
                      {metrics.map((m, i) => (
                        <View key={i} style={[overlayStyles.bulletRow, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(255,255,255,0.05)' }]}>
                          <View style={[overlayStyles.bulletDot, { backgroundColor: '#4A90D9' }]} />
                          <Text style={[overlayStyles.bulletText, { fontSize: 14 * ddScale, lineHeight: 22 * ddScale }]}>
                            {renderHighlighted(m, allTags(data))}
                          </Text>
                        </View>
                      ))}
                    </View></Stagger>
                  )}

                  {/* Story */}
                  {(data.narrative || (data.storySections && data.storySections.length > 0)) && (
                    <Stagger delay={200}><View style={{ marginTop: 4 }}>
                      <View style={overlayStyles.sectionLabelRow}>
                        <Text style={overlayStyles.sectionLabel}>THE STORY</Text>
                        <View style={overlayStyles.labelDivider} />
                      </View>
                      {data.degraded && (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(245,158,11,0.08)', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7, marginBottom: 10 }}>
                          <Text style={{ fontSize: 11 }}>⚠️</Text>
                          <Text style={{ color: '#f59e0b', fontSize: 11, fontWeight: '600', flex: 1 }}>AI story unavailable right now — showing the source summary. Pull to refresh to retry.</Text>
                        </View>
                      )}
                      {(() => {
                        const narrativeText = data.narrative && data.narrative.trim().length > 200 ? data.narrative : null;
                        if (narrativeText) {
                          return narrativeText.split(/\n\n+/).filter(p => p && !isSourcePara(p)).map((p, i) => (
                            <Text key={i} style={[overlayStyles.narrativePara, { fontSize: 16 * ddScale, lineHeight: 27 * ddScale }]}>
                              {renderHighlighted(p, allTags(data))}
                            </Text>
                          ));
                        }
                        if (data.storySections && data.storySections.length > 0) {
                          return data.storySections.flatMap((sec, si) =>
                            sec.body.split(/\n\n+/).filter(p => p && !isSourcePara(p)).map((p, pi) => (
                              <Text key={`${si}-${pi}`} style={[overlayStyles.narrativePara, { fontSize: 16 * ddScale, lineHeight: 27 * ddScale }]}>
                                {renderHighlighted(p, allTags(data))}
                              </Text>
                            ))
                          );
                        }
                        return data.narrative.split(/\n\n+/).filter(p => p && !isSourcePara(p)).map((p, i) => (
                          <Text key={i} style={overlayStyles.narrativePara}>
                            {renderHighlighted(p, allTags(data))}
                          </Text>
                        ));
                      })()}
                    </View></Stagger>
                  )}

                  {/* Follow the Story — gated by Customize → showDeepDiveEntities. */}
                  {showDeepDiveEntities && (data.keyPeople?.length || data.keyCompanies?.length || data.topics?.length) ? (
                    <Stagger delay={280}><View style={{ marginTop: 4 }}>
                      <View style={overlayStyles.sectionLabelRow}>
                        <Ionicons name="sparkles" size={11} color={VIOLET} />
                        <Text style={[overlayStyles.sectionLabel, { marginLeft: 6 }]}>FOLLOW THE STORY</Text>
                        <View style={overlayStyles.labelDivider} />
                      </View>
                      {!!data.keyPeople?.length && <EntityBlock label="KEY PEOPLE" items={data.keyPeople} />}
                      {!!data.keyCompanies?.length && <EntityBlock label="KEY ORGANIZATIONS" items={data.keyCompanies} />}
                      {!!data.topics?.length && <EntityBlock label="TOPICS" items={data.topics} subtle />}
                    </View></Stagger>
                  ) : null}

                  {/* Curious? Questions — gated by Customize → showDeepDiveCurious. */}
                  {showDeepDiveCurious && data.questions.length > 0 && (
                    <Stagger delay={360}><View style={{ marginTop: 4 }}>
                      <View style={overlayStyles.sectionLabelRow}>
                        <Ionicons name="sparkles" size={11} color={VIOLET} />
                        <Text style={[overlayStyles.sectionLabel, { marginLeft: 6 }]}>CURIOUS?</Text>
                        <View style={overlayStyles.labelDivider} />
                      </View>
                      {data.questions.slice(0, 4).map((q, i) => (
                        <QuestionItem
                          key={i}
                          question={q}
                          story={story}
                          narrative={data.narrative}
                          scale={ddScale}
                        />
                      ))}
                    </View></Stagger>
                  )}

                  {/* Related Coverage */}
                  {item.allStories.length > 1 && (
                    <Stagger delay={440}><View style={{ marginTop: 4 }}>
                      <View style={overlayStyles.sectionLabelRow}>
                        <Text style={overlayStyles.sectionLabel}>
                          EARLIER IN STORY
                        </Text>
                        <View style={overlayStyles.labelDivider} />
                      </View>
                      {/* Was allStories.slice(1, 6) — assumed index 0 is
                          always the primary/currently-open story, but
                          pickPrimary() (used when this list was built) can
                          choose an article that ISN'T at index 0. When it
                          didn't, the open story stayed in this "related"
                          list — tapping its own duplicate card set
                          openedItem to the SAME id, so DeepDiveOverlay's
                          key didn't change, it never remounted, and nothing
                          visibly happened (read as "goes back to the main
                          article"). Filter by identity instead of position. */}
                      {item.allStories.filter(s => s.id !== story.id).slice(0, 5).map((s, i) => {
                        const srcUrl = s.sources?.[0]?.url ?? null;
                        return (
                          <RelatedStoryCard
                            key={s.id || i}
                            s={s}
                            onPress={() => onOpenRelated ? onOpenRelated(s) : srcUrl && WebBrowser.openBrowserAsync(srcUrl).catch(() => {})}
                          />
                        );
                      })}
                    </View></Stagger>
                  )}
                </>
              ) : null}
            </View>
          </ScrollView>

        {/* Floating top bar — absolute, sits over the hero image */}
        <View
          pointerEvents="box-none"
          style={[overlayStyles.topBarFloating, { paddingTop: insets.top + 10 }]}
        >
          <LinearGradient
            colors={['rgba(0,0,0,0.7)', 'rgba(0,0,0,0.3)', 'transparent']}
            locations={[0, 0.6, 1]}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
          <Pressable onPress={onClose} hitSlop={12} style={overlayStyles.iconBtn}>
            <Ionicons name="chevron-back" size={20} color="#fff" />
          </Pressable>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Pressable
              onPress={() => setFollowing(toggleFollow({ id: story.id, headline: story.headline, imageUrl: story.imageUrl }))}
              hitSlop={8}
              style={[overlayStyles.iconBtn, following && { backgroundColor: `${accent}33`, borderColor: accent }]}>
              <Ionicons name={following ? 'star' : 'star-outline'} size={17} color={following ? accent : '#fff'} />
            </Pressable>
            <View style={overlayStyles.brandPill}>
              <Ionicons name="sparkles" size={11} color={VIOLET} />
              <Text style={[overlayStyles.brandText, { color: VIOLET }]}>AI DEEP DIVE</Text>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

// ── Q&A item with inline expand ─────────────────────────────────────────────
function QuestionItem({ question, story, narrative, scale = 1 }: {
  question: string; story: Story; narrative?: string; scale?: number;
}) {
  const cacheKey = useMemo(() => {
    let h = 5381;
    const s = story.headline + '::' + question;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
    return (h >>> 0).toString(36);
  }, [story.headline, question]);
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ctrlRef = useRef<AbortController | null>(null);
  const userCancelledRef = useRef(false);

  useEffect(() => {
    AsyncStorage.getItem(ASK_CACHE_PREFIX + cacheKey)
      .then(raw => {
        if (!raw) return;
        try {
          const p = JSON.parse(raw);
          if (Date.now() - p.at < CACHE_TTL_MS) setAnswer(p.answer);
        } catch {}
      });
  }, [cacheKey]);

  const cancelAnswer = useCallback(() => {
    userCancelledRef.current = true;
    ctrlRef.current?.abort();
  }, []);

  const fetchAnswer = useCallback(async () => {
    if (answer || loading) return;
    setLoading(true);
    setError(null);
    userCancelledRef.current = false;
    try {
      const ctrl = new AbortController();
      ctrlRef.current = ctrl;
      const t = setTimeout(() => ctrl.abort(), 25000);
      const r = await fetch(ASK_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question,
          headline: story.headline,
          summary: story.summary,
          narrative,
        }),
        signal: ctrl.signal,
      });
      clearTimeout(t);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data: { answer?: string } = await r.json();
      if (!data.answer) throw new Error('No answer');
      setAnswer(data.answer);
      AsyncStorage.setItem(ASK_CACHE_PREFIX + cacheKey, JSON.stringify({ answer: data.answer, at: Date.now() })).catch(() => {});
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        if (!userCancelledRef.current) setError('Timed out — try again.');
        // user-cancelled: just stop loading, no error
      } else {
        setError(String(e instanceof Error ? e.message : e));
      }
    } finally {
      setLoading(false);
    }
  }, [answer, loading, narrative, question, story.headline, story.summary, cacheKey]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !answer && !loading) fetchAnswer();
  };

  return (
    <View style={overlayStyles.questionItem}>
      <Pressable onPress={toggle} style={overlayStyles.questionRow}>
        <Ionicons name="sparkles" size={12} color={VIOLET} />
        <Text style={[overlayStyles.questionText, { fontSize: 13 * scale, lineHeight: 18 * scale }]}>{question.replace(/\*\*/g, '')}</Text>
        <Text style={[overlayStyles.questionChevron, { color: VIOLET, transform: [{ rotate: open ? '90deg' : '0deg' }] }]}>›</Text>
      </Pressable>
      {open && (
        <View style={overlayStyles.answerWrap}>
          {loading ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <TypingDots color={VIOLET} />
              <Text style={{ color: '#aaa', fontSize: 12 }}>Thinking…</Text>
              <Pressable onPress={cancelAnswer} style={{ marginLeft: 4 }}>
                <Text style={{ color: '#ff8888', fontSize: 11, fontWeight: '700' }}>CANCEL</Text>
              </Pressable>
            </View>
          ) : error ? (
            <View>
              <Text style={{ color: '#ff8888', fontSize: 12 }}>{error}</Text>
              <Pressable onPress={() => { setError(null); fetchAnswer(); }} style={overlayStyles.retryBtn}>
                <Text style={overlayStyles.retryBtnText}>RETRY</Text>
              </Pressable>
            </View>
          ) : answer ? (
            <Text style={[overlayStyles.answerText, { fontSize: 13.5 * scale, lineHeight: 21 * scale }]}>{answer}</Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

function EntityBlock({ label, items, subtle }: { label: string; items: string[]; subtle?: boolean }) {
  const [followed, setFollowed] = React.useState<Set<string>>(() => new Set(getFollowedEntities()));
  return (
    <View style={overlayStyles.entityBlock}>
      <Text style={overlayStyles.entityLabel}>{label}</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
        {items.map((it, i) => {
          const isOn = followed.has(it.toLowerCase());
          return (
            <Pressable key={i} onPress={() => {
              const on = toggleFollowEntity(it);
              setFollowed(prev => { const s = new Set(prev); on ? s.add(it.toLowerCase()) : s.delete(it.toLowerCase()); return s; });
            }} style={[
              overlayStyles.entityChip,
              isOn && { backgroundColor: 'rgba(52,199,89,0.18)', borderColor: '#34C759' },
              !isOn && subtle && { backgroundColor: `${VIOLET}1a`, borderColor: `${VIOLET}33` },
            ]}>
              {isOn && <Ionicons name="checkmark" size={10} color="#34C759" style={{ marginRight: 3 }} />}
              <Text style={[
                overlayStyles.entityChipText,
                isOn && { color: '#34C759', fontWeight: '700' },
                !isOn && subtle && { color: VIOLET, fontWeight: '700' },
              ]}>{it}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function InlineLoader({ showColdHint }: { showColdHint: boolean }) {
  return (
    <View style={[overlayStyles.loaderCard, { overflow: 'hidden' }]}>
      <SweepBar />
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <TypingDots color={VIOLET} />
        <Text style={{ color: '#ccc', fontSize: 12, fontWeight: '500' }}>Distilling story…</Text>
      </View>
      {showColdHint && (
        <Text style={overlayStyles.coldHint}>
          Backend warming up (Render free tier). First request after idle takes ~20s.
        </Text>
      )}
    </View>
  );
}

// Top-edge violet sweep bar — animated translateX of a gradient strip.
function SweepBar() {
  const x = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.loop(Animated.timing(x, { toValue: 1, duration: 1600, useNativeDriver: true })).start();
  }, [x]);
  const tx = x.interpolate({ inputRange: [0, 1], outputRange: [-200, 400] });
  return (
    <View style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 2, overflow: 'hidden' }}>
      <Animated.View style={{ position: 'absolute', top: 0, height: 2, width: 200, transform: [{ translateX: tx }] }}>
        <LinearGradient
          colors={['transparent', VIOLET, 'transparent']}
          start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }}
          style={{ flex: 1 }}
        />
      </Animated.View>
    </View>
  );
}

// ── Animation helpers ───────────────────────────────────────────────────────
function Stagger({ delay, children }: { delay: number; children: React.ReactNode }) {
  const opacity = useRef(new Animated.Value(0)).current;
  const translateY = useRef(new Animated.Value(10)).current;
  useEffect(() => {
    Animated.parallel([
      Animated.timing(opacity, { toValue: 1, duration: 450, delay, useNativeDriver: true }),
      Animated.timing(translateY, { toValue: 0, duration: 450, delay, useNativeDriver: true }),
    ]).start();
  }, [opacity, translateY, delay]);
  return <Animated.View style={{ opacity, transform: [{ translateY }] }}>{children}</Animated.View>;
}

function TypingDots({ color = VIOLET }: { color?: string }) {
  const d1 = useRef(new Animated.Value(0)).current;
  const d2 = useRef(new Animated.Value(0)).current;
  const d3 = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const seq = (v: Animated.Value, delay: number) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(delay),
          Animated.timing(v, { toValue: 1, duration: 330, useNativeDriver: true }),
          Animated.timing(v, { toValue: 0, duration: 330, useNativeDriver: true }),
          Animated.delay(440 - delay),
        ])
      );
    const animations = [seq(d1, 0), seq(d2, 180), seq(d3, 360)];
    animations.forEach(a => a.start());
    return () => animations.forEach(a => a.stop());
  }, [d1, d2, d3]);
  const dot = (v: Animated.Value) => ({
    width: 6, height: 6, borderRadius: 3, backgroundColor: color,
    opacity: v.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] }),
    transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [0, -4] }) }],
  });
  return (
    <View style={{ flexDirection: 'row', gap: 4, alignItems: 'center' }}>
      <Animated.View style={dot(d1)} />
      <Animated.View style={dot(d2)} />
      <Animated.View style={dot(d3)} />
    </View>
  );
}

// Bounce-in for card text overlay — spring slide-up when card mounts.
function CardTextBounce({ children }: { children: React.ReactNode }) {
  const ty = useRef(new Animated.Value(24)).current;
  const op = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.parallel([
      Animated.spring(ty, { toValue: 0, friction: 5, tension: 80, useNativeDriver: true }),
      Animated.timing(op, { toValue: 1, duration: 350, useNativeDriver: true }),
    ]).start();
  }, [ty, op]);
  return (
    <Animated.View style={[styles.cardTextBlock, { opacity: op, transform: [{ translateY: ty }] }]}>
      {children}
    </Animated.View>
  );
}

// Initial-load shimmer skeleton — full-screen with violet typing dots overlay.
function AIFeedSkeleton() {
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    // Native driver so the shimmer keeps animating even while the JS thread
    // is busy fetching/parsing the feed (was false → froze during load).
    Animated.loop(Animated.timing(v, { toValue: 1, duration: 1400, useNativeDriver: true })).start();
  }, [v]);
  const opacity = v.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.35, 0.7, 0.35] });
  return (
    <View style={{ flex: 1, paddingHorizontal: 22, justifyContent: 'flex-end', paddingBottom: 140 }}>
      <Animated.View style={{ height: 14, width: '40%', borderRadius: 4, backgroundColor: '#1a1a22', opacity, marginBottom: 14 }} />
      <Animated.View style={{ height: 28, width: '92%', borderRadius: 6, backgroundColor: '#22222c', opacity, marginBottom: 8 }} />
      <Animated.View style={{ height: 28, width: '72%', borderRadius: 6, backgroundColor: '#22222c', opacity, marginBottom: 18 }} />
      <Animated.View style={{ height: 12, width: '60%', borderRadius: 4, backgroundColor: '#16161c', opacity }} />
      <View style={{ position: 'absolute', left: 0, right: 0, top: '45%', alignItems: 'center', gap: 12 }}>
        <TypingDots color={VIOLET} />
        <Text style={{ color: '#888', fontSize: 13, fontWeight: '500' }}>Loading breaking news…</Text>
      </View>
    </View>
  );
}

// Spring-pop emoji for "all caught up".
function CelebratePop() {
  const s = useRef(new Animated.Value(0.4)).current;
  const r = useRef(new Animated.Value(-20)).current;
  useEffect(() => {
    Animated.parallel([
      Animated.sequence([
        Animated.timing(s, { toValue: 1.25, duration: 420, useNativeDriver: true }),
        Animated.spring(s, { toValue: 1, friction: 4, tension: 100, useNativeDriver: true }),
      ]),
      Animated.timing(r, { toValue: 0, duration: 600, useNativeDriver: true }),
    ]).start();
  }, [s, r]);
  return (
    <Animated.Text style={{ fontSize: 38, marginBottom: 8, transform: [{ scale: s }, { rotate: r.interpolate({ inputRange: [-20, 0], outputRange: ['-20deg', '0deg'] }) }] }}>
      🎉
    </Animated.Text>
  );
}

function NoImageFallback({ dominant, accent }: {
  dominant: string; accent: string; source?: string; url?: string;
}) {
  // Branded network-node banner whenever an article has no thumbnail.
  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: '#05060c' }]}>
      <Image source={FALLBACK_IMG} style={StyleSheet.absoluteFill} contentFit="cover" />
      <LinearGradient
        colors={[dominant + '33', 'transparent', accent + '1f']}
        locations={[0, 0.45, 1]}
        style={StyleSheet.absoluteFill}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
      />
    </View>
  );
}

function DDHero({ uri }: { uri: string }) {
  const scale = useRef(new Animated.Value(1.1)).current;
  useEffect(() => {
    Animated.timing(scale, { toValue: 1, duration: 600, useNativeDriver: true }).start();
  }, [scale]);
  return (
    <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ scale }] }]}>
      <Image source={{ uri }} style={StyleSheet.absoluteFill} contentFit="cover" />
    </Animated.View>
  );
}

function TickNumber({ to, dur = 600 }: { to: number; dur?: number }) {
  const [v, setV] = useState(0);
  useEffect(() => {
    const start = Date.now();
    let raf = 0;
    const tick = () => {
      const p = Math.min(1, (Date.now() - start) / dur);
      const eased = 1 - Math.pow(1 - p, 3);
      setV(Math.round(eased * to));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [to, dur]);
  return <>{v}</>;
}

function InlineError({ text, onRetry, accent }: { text: string; onRetry?: () => void; accent?: string }) {
  const c = accent || VIOLET;
  return (
    <View style={overlayStyles.errorCard}>
      <Text style={{ color: '#ff8888', fontWeight: '700', fontSize: 13, marginBottom: 4 }}>Couldn't generate</Text>
      <Text style={{ color: '#aaa', fontSize: 11, marginBottom: onRetry ? 14 : 0 }}>{text}</Text>
      {onRetry && (
        <>
          <Pressable onPress={onRetry} style={{
            flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
            paddingVertical: 11, borderRadius: 12,
            backgroundColor: `${c}22`, borderWidth: 1, borderColor: `${c}66`,
          }}>
            <Ionicons name="refresh" size={15} color={c} />
            <Text style={{ color: c, fontSize: 13, fontWeight: '800', letterSpacing: 0.5 }}>RETRY</Text>
          </Pressable>
          <Text style={{ color: 'rgba(255,255,255,0.35)', fontSize: 10, textAlign: 'center', marginTop: 9 }}>
            or pull down to refresh
          </Text>
        </>
      )}
    </View>
  );
}

// ── Highlight entities inline ───────────────────────────────────────────────
function renderHighlighted(text: string, tags: string[]): React.ReactNode[] {
  // Strip + capture **bold** markdown emitted by the AI for entity emphasis.
  const boldRe = /\*\*([^*]+)\*\*/g;
  const segs: Array<{ text: string; bold: boolean }> = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = boldRe.exec(text)) !== null) {
    if (m.index > last) segs.push({ text: text.slice(last, m.index), bold: false });
    segs.push({ text: m[1], bold: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) segs.push({ text: text.slice(last), bold: false });
  if (segs.length === 0) segs.push({ text, bold: false });

  const escaped = tags && tags.length > 0
    ? tags.sort((a, b) => b.length - a.length).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    : [];
  const re = escaped.length > 0 ? new RegExp(`\\b(${escaped.join('|')})\\b`, 'gi') : null;

  const out: React.ReactNode[] = [];
  segs.forEach((seg, si) => {
    if (seg.bold) {
      out.push(<EntityPulse key={`b${si}`} text={seg.text} />);
      return;
    }
    if (!re) { out.push(seg.text); return; }
    const parts = seg.text.split(re);
    parts.forEach((p, i) => {
      if (i % 2 === 1) out.push(<EntityPulse key={`t${si}-${i}`} text={p} />);
      else out.push(p);
    });
  });
  return out;
}

// Inline animated text — flashes a violet background once, then settles to a
// subtle steady tint. Matches the web .dd-entity-pulse keyframe.
function EntityPulse({ text }: { text: string }) {
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.sequence([
      Animated.delay(500),
      Animated.timing(v, { toValue: 1, duration: 450, useNativeDriver: false }),
      Animated.timing(v, { toValue: 0.25, duration: 900, useNativeDriver: false }),
    ]).start();
  }, [v]);
  const bg = v.interpolate({ inputRange: [0, 1], outputRange: ['rgba(185,148,255,0)', 'rgba(185,148,255,0.32)'] });
  return (
    <Animated.Text style={{ color: '#fff', fontWeight: '700', backgroundColor: bg }}>
      {text}
    </Animated.Text>
  );
}

function allTags(d: DeepDiveData): string[] {
  return [...(d.tags ?? []), ...(d.keyPeople ?? []), ...(d.keyCompanies ?? [])];
}

// ── Styles ──────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  briefBar: {
    position: 'absolute', left: 12, right: 12, zIndex: 50,
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 12, paddingVertical: 10, borderRadius: 16,
    backgroundColor: 'rgba(18,16,28,0.96)', borderWidth: 1, borderColor: 'rgba(185,148,255,0.35)',
  },
  briefLabel: { color: VIOLET, fontSize: 9, fontWeight: '800', letterSpacing: 1.2 },
  briefTitle: { color: '#eee', fontSize: 13, fontWeight: '600', marginTop: 1 },
  briefBtn: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.06)' },
  container: { flex: 1, backgroundColor: '#050507' },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24 },
  loadingText: { color: '#888', fontSize: 13, fontWeight: '500' },
  errorText: { color: '#ff8888', fontSize: 13, fontWeight: '500', textAlign: 'center' },
  retryBtn: {
    paddingHorizontal: 18, paddingVertical: 10,
    borderRadius: 999, borderWidth: StyleSheet.hairlineWidth, borderColor: '#2A2A2A',
    marginTop: 6,
  },
  retryText: { color: '#fff', fontSize: 11, fontWeight: '700', letterSpacing: 1.2 },

  header: {
    position: 'absolute', top: 0, left: 0, right: 0, zIndex: 10,
    paddingBottom: 12,
  },
  pill: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999,
    backgroundColor: 'rgba(20,20,28,0.7)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.1)',
  },
  pillText: { color: '#fff', fontSize: 11, fontWeight: '800', letterSpacing: 1.4 },

  readyBadge: {
    position: 'absolute', left: 14, zIndex: 5,
    flexDirection: 'row', alignItems: 'center', gap: 5,
    paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999,
    backgroundColor: 'rgba(34,197,94,0.18)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(34,197,94,0.4)',
  },
  readyText: { color: '#86efac', fontSize: 9, fontWeight: '800', letterSpacing: 1.2 },

  cardTextBlock: { position: 'absolute', left: 0, right: 0, bottom: 100, paddingHorizontal: 22, gap: 12 },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  metaText: { fontSize: 11, fontWeight: '800', letterSpacing: 1.4 },
  sourceCountPill: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.15)' },
  sourceCountText: { color: '#fff', fontSize: 9, fontWeight: '800', letterSpacing: 0.8 },
  cardHeadline: {
    color: '#fff', fontSize: 26, fontWeight: '800',
    lineHeight: 32, letterSpacing: -0.5,
    textShadowColor: 'rgba(0,0,0,0.7)', textShadowOffset: { width: 0, height: 4 }, textShadowRadius: 24,
  },
  cardSummary: { color: '#e5e5e5', fontSize: 15, lineHeight: 22 },
  footerCard: {
    alignItems: 'center', justifyContent: 'center', backgroundColor: '#050507', gap: 12,
  },
});

const overlayStyles = StyleSheet.create({
  topBar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingTop: 4, paddingBottom: 10,
  },
  topBarFloating: {
    position: 'absolute', top: 0, left: 0, right: 0, zIndex: 10,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingBottom: 14,
  },
  iconBtn: {
    width: 38, height: 38, borderRadius: 19,
    backgroundColor: 'rgba(20,20,28,0.7)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.1)',
    alignItems: 'center', justifyContent: 'center',
  },
  brandPill: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999,
    backgroundColor: 'rgba(20,20,28,0.7)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.1)',
  },
  brandText: { fontSize: 11, fontWeight: '800', letterSpacing: 1.4 },

  heroTags: {
    position: 'absolute', left: 16, right: 16, bottom: 18,
    flexDirection: 'row', flexWrap: 'wrap', gap: 6,
  },
  tagChip: {
    paddingHorizontal: 11, paddingVertical: 5, borderRadius: 999,
    backgroundColor: 'rgba(20,20,28,0.75)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.18)',
  },
  tagChipText: { color: '#eee', fontSize: 10, fontWeight: '700', letterSpacing: 0.5 },

  body: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  headline: { color: '#fff', fontSize: 24, fontWeight: '800', lineHeight: 30, letterSpacing: -0.4 },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  metaText: { fontSize: 10, fontWeight: '800', letterSpacing: 1.4 },
  sourceCountPill: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.1)' },
  sourceCountText: { color: '#fff', fontSize: 9, fontWeight: '800', letterSpacing: 0.8 },

  card: {
    backgroundColor: 'rgba(15,15,22,0.5)',
    borderRadius: 16, padding: 22,
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.06)',
  },
  sectionLabelRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 14 },
  sectionLabel: { color: VIOLET, fontSize: 10, fontWeight: '800', letterSpacing: 2 },
  labelDivider: { flex: 1, height: 1, backgroundColor: `${VIOLET}33`, marginLeft: 8 },
  bulletRow: { flexDirection: 'row', gap: 12, paddingVertical: 7, alignItems: 'flex-start' },
  bulletDot: { width: 6, height: 6, borderRadius: 4, marginTop: 9, backgroundColor: VIOLET },
  bulletText: { flex: 1, color: '#cfcfd8', fontSize: 15.5, lineHeight: 25 },

  insightCard: {
    position: 'relative', padding: 22, paddingLeft: 28,
    borderRadius: 14,
    backgroundColor: 'rgba(255,197,66,0.06)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,197,66,0.18)',
  },
  insightBar: {
    position: 'absolute', left: 0, top: 14, bottom: 14, width: 3,
    backgroundColor: GOLD, borderRadius: 999,
  },
  insightLabel: { color: GOLD, fontSize: 10, fontWeight: '800', letterSpacing: 1.6, marginBottom: 8 },
  insightText: { color: '#fff', fontSize: 15.5, lineHeight: 24, fontWeight: '500', fontStyle: 'italic' },

  quoteCard: {
    position: 'relative', padding: 22, paddingLeft: 28,
    borderRadius: 14,
    backgroundColor: 'rgba(185,148,255,0.06)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(185,148,255,0.18)',
  },
  quoteBar: {
    position: 'absolute', left: 0, top: 14, bottom: 14, width: 3,
    backgroundColor: VIOLET, borderRadius: 999,
  },
  quoteLabel: { color: VIOLET, fontSize: 10, fontWeight: '800', letterSpacing: 1.6, marginBottom: 8 },
  quoteText: { color: '#e8e8ee', fontSize: 15, lineHeight: 24, fontWeight: '500', fontStyle: 'italic' },
  quoteAttr: { color: '#888', fontSize: 12, fontWeight: '600', marginTop: 10 },

  narrativePara: { color: '#c8c8d4', fontSize: 16, lineHeight: 27, marginBottom: 16 },
  storyHeading: { color: VIOLET, fontSize: 11, fontWeight: '800', letterSpacing: 1.6, marginBottom: 10, textTransform: 'uppercase' },

  entityBlock: {
    marginBottom: 12, padding: 16, borderRadius: 14,
    backgroundColor: 'rgba(15,15,22,0.5)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.06)',
  },
  entityLabel: { color: '#666', fontSize: 9, fontWeight: '800', letterSpacing: 1.4, marginBottom: 10 },
  entityChip: {
    paddingHorizontal: 11, paddingVertical: 5, borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.1)',
    flexDirection: 'row', alignItems: 'center',
  },
  entityChipText: { color: '#e8e8e8', fontSize: 11.5, fontWeight: '500' },

  questionItem: {
    borderRadius: 12, overflow: 'hidden', marginBottom: 8,
    backgroundColor: 'rgba(255,255,255,0.04)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.08)',
  },
  questionRow: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 14 },
  questionText: { flex: 1, color: '#e8e8e8', fontSize: 13, lineHeight: 18, fontWeight: '500' },
  questionChevron: { fontSize: 16, fontWeight: '700' },
  answerWrap: { padding: 14, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(255,255,255,0.05)' },
  answerText: { color: '#cfcfd8', fontSize: 13.5, lineHeight: 21 },
  retryBtn: {
    alignSelf: 'flex-start', marginTop: 8,
    paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,136,136,0.4)',
  },
  retryBtnText: { color: '#ff8888', fontSize: 10, fontWeight: '700', letterSpacing: 1.2 },

  sourceRow: {
    flexDirection: 'row', alignItems: 'flex-start',
    padding: 14, borderRadius: 12, marginBottom: 8,
    backgroundColor: 'rgba(185,148,255,0.05)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(185,148,255,0.12)',
  },
  relatedRow: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 10,
    padding: 12, borderRadius: 12, marginBottom: 8,
    backgroundColor: 'rgba(185,148,255,0.05)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(185,148,255,0.12)',
  },
  relatedCard: {
    borderRadius: 14, marginBottom: 10, overflow: 'hidden',
    backgroundColor: 'rgba(185,148,255,0.05)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(185,148,255,0.12)',
  },
  relatedCardImage: { width: '100%', height: 160 },
  relatedCardImageFallback: { width: '100%', height: 80, backgroundColor: 'rgba(185,148,255,0.08)' },
  relatedCardBody: { padding: 14 },
  relatedCardHeadline: { color: '#f0f0f0', fontSize: 15, fontWeight: '700', lineHeight: 21, marginTop: 4 },
  relatedCardCta: { color: VIOLET, fontSize: 10, fontWeight: '800', letterSpacing: 0.8, marginTop: 10 },
  relatedThumb: { width: 64, height: 64, borderRadius: 8, flexShrink: 0 },
  relatedSummary: { color: 'rgba(255,255,255,0.4)', fontSize: 12, lineHeight: 17, marginTop: 5 },
  sourceName: { color: 'rgba(255,255,255,0.45)', fontSize: 10, fontWeight: '800', letterSpacing: 1.2 },
  sourceArrow: { fontSize: 14, fontWeight: '700' },

  loaderCard: {
    padding: 18, borderRadius: 14, gap: 10,
    backgroundColor: 'rgba(15,15,22,0.7)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.06)',
  },
  coldHint: { color: '#888', fontSize: 11, lineHeight: 16, paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(255,255,255,0.05)' },
  errorCard: {
    padding: 16, borderRadius: 14,
    backgroundColor: 'rgba(40,20,20,0.4)',
    borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,80,80,0.15)',
  },
});

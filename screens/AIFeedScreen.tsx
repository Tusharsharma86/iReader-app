import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import * as WebBrowser from 'expo-web-browser';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, AppState, FlatList, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSettings } from '../contexts/SettingsContext';
import { useSource } from '../contexts/SourceContext';
import { useTabBarAutoHide } from '../utils/tabBarAnim';
import { trackArticleRead } from '../utils/usageTracker';
import { trackArticleOpen } from '../utils/personalization';
import { FALLBACK_IMG } from '../utils/fallback';
import { lighten, getArticleColor } from '../utils/colors';
import { AI_TABS, type AiCard, type AiTopic, getAiCards, missingPointsTop, prefetchAllAiTabs, refreshAiTab, restoreAiFeed, subscribeAiFeed } from '../utils/aiFeedStore';

const VIOLET = '#b994ff';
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

function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
// ── Main Screen ─────────────────────────────────────────────────────────────
// Big cards, each with its picture and up to 5 AI points prepared on the
// server ahead of time (utils/aiFeedStore). Same tabs as the main feed. Every
// tab is prefetched at app start and kept on disk, so the feed opens on ready
// cards. Every card shows its summary, then its AI points once ready. Tap a card
// to open the article.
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

  // Tap the AI Feed tab while on it: back to the top.
  const navigation = useNavigation();
  useFocusEffect(useCallback(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parent = (navigation as any).getParent?.();
    if (!parent) return;
    const unsub = parent.addListener('tabPress', () => {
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

  // Push tap (written by App.tsx) opens that story's article.
  const checkPendingOpen = useCallback(() => {
    AsyncStorage.getItem('@aifeed_pending_open').then(raw => {
      if (!raw) return;
      AsyncStorage.removeItem('@aifeed_pending_open').catch(() => {});
      try {
        const a = JSON.parse(raw) as { id: string; headline: string; summary: string; imageUrl: string; url: string; source: string; publishedAt: string; at: number };
        if (Date.now() - a.at > 5 * 60_000 || !a.headline) return;
        const sources = a.url ? [{ name: a.source, url: a.url }] : [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (navigation as any).navigate('Article', {
          id: a.id, url: a.url ?? '', image: a.imageUrl ?? '', headline: a.headline,
          summary: a.summary ?? '', source: a.source ?? '', publishedAt: a.publishedAt,
          dominantColor: getArticleColor(a.id || a.headline),
          sources: JSON.stringify(sources), allStories: JSON.stringify([{ id: a.id, headline: a.headline, summary: a.summary, imageUrl: a.imageUrl, publishedAt: a.publishedAt, sources }]),
        });
      } catch {}
    }).catch(() => {});
  }, [navigation]);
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

  // Tapping a card opens the article itself, same screen as the main feed.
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
      onOpen={() => openArticle(item)} />
  ), [cardW, colorFor, openArticle]);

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
const BigCard = React.memo(function BigCard({ card, width, accent, onOpen }: {
  card: AiCard; width: number; accent: string; onOpen: () => void;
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


import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTabBarActions } from '../contexts/TabBarContext';
import { useSettings } from '../contexts/SettingsContext';
import { useSource } from '../contexts/SourceContext';
import { lighten, getArticleColor } from '../utils/colors';
import { FALLBACK_IMG } from '../utils/fallback';
import { trackArticleOpen } from '../utils/personalization';
import { useRouter } from '../contexts/RouterContext';
import { AI_TABS, type AiCard, type AiTopic, getAiCards, missingPointsTop, prefetchAllAiTabs, refreshAiTab, restoreAiFeed, subscribeAiFeed } from '../utils/aiFeedStore';

const VIOLET = '#b994ff';
function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
const FACT_SPLIT_RE = /(\$[\d,.]+\s?(?:billion|million|trillion|crore|lakh|[BMKTbmkt]\b)?|\d[\d,.]*\s?(?:billion|million|trillion|crore|lakh|percent|%|bps)|\d[\d,.]*)/g;
function highlightFacts(text: string, color: string): React.ReactNode[] {
  return text.split(FACT_SPLIT_RE).map((seg, j) =>
    j % 2 === 1 ? <span key={j} style={{ color, fontWeight: 700 }}>{seg}</span> : seg,
  );
}
function FactText({ text, color }: { text: string; color: string }) {
  return <>{text.split(/\*\*([^*]+)\*\*/g).map((seg, i) =>
    i % 2 === 1
      ? <span key={i} style={{ color, fontWeight: 700 }}>{seg}</span>
      : <React.Fragment key={i}>{highlightFacts(seg, color)}</React.Fragment>,
  )}</>;
}

// ── Main screen ─────────────────────────────────────────────────────────────
// Same as the native app: big cards, each with its picture and up to 5 AI
// points prepared on the server ahead of time (utils/aiFeedStore). Same tabs
// as the main feed. Every tab is loaded in the background and kept in
// localStorage, so the feed opens on ready cards. A card without points yet
// shows its summary instead of a spinner. Tap a card to open the article.
const AI_TAB_KEY = '@aifeed_tab_v1';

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
  const { activeSources } = useSource();
  const { hiddenTopics } = useSettings();
  const { reportScroll } = useTabBarActions();
  const tabs = useMemo(
    () => AI_TABS.filter(t => t.topic === 'myspace' || !hiddenTopics.includes(t.topic)),
    [hiddenTopics],
  );
  const initialTopic = useMemo<AiTopic>(() => {
    restoreAiFeed();
    try {
      const raw = localStorage.getItem(AI_TAB_KEY);
      if (raw && AI_TABS.some(t => t.topic === raw)) return raw as AiTopic;
    } catch {}
    return 'breaking';
  }, []);
  const [topic, setTopicState] = useState<AiTopic>(initialTopic);
  const topicRef = useRef<AiTopic>(initialTopic);
  topicRef.current = topic;
  const [entry, setEntry] = useState(() => getAiCards(initialTopic));
  const [loading, setLoading] = useState(() => !getAiCards(initialTopic));
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const { navigate } = useRouter();
  // Reading spot per tab: leaving the AI Feed (an article, another screen)
  // unmounts it, so put the list back where it was once its cards are in.
  const pendingTop = useRef<number | null>(null);
  const openArticle = useCallback((c: AiCard) => {
    const s = c.primary;
    trackArticleOpen(s);
    navigate({
      name: 'Article',
      params: {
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
      },
    });
  }, [navigate]);
  const retryRef = useRef<{ topic: AiTopic | null; tries: number; timer: ReturnType<typeof setTimeout> | null }>({ topic: null, tries: 0, timer: null });

  // AI Feed tab tapped while open → back to the top.
  useEffect(() => {
    const handler = () => { webScroll[topicRef.current] = 0; scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' }); };
    window.addEventListener('aifeed-scroll-top', handler);
    return () => window.removeEventListener('aifeed-scroll-top', handler);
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

  const load = useCallback(async (t: AiTopic, mode: 'initial' | 'silent') => {
    if (mode === 'initial') setLoading(true);
    try {
      const cards = await refreshAiTab(t);
      if (topicRef.current === t) { setEntry(getAiCards(t)); setError(null); }
      scheduleRetry(t, cards);
    } catch (e) {
      if (topicRef.current === t && !getAiCards(t)) setError(String(e instanceof Error ? e.message : e));
    } finally {
      if (mode === 'initial' && topicRef.current === t) setLoading(false);
    }
  }, [scheduleRetry]);

  const showTopic = useCallback((t: AiTopic) => {
    topicRef.current = t;
    setTopicState(t);
    const cached = getAiCards(t);
    setEntry(cached);
    setError(null);
    setLoading(!cached);
    pendingTop.current = webScroll[t] ?? 0;
    if (scrollRef.current) scrollRef.current.scrollTop = pendingTop.current;
    if (!cached) load(t, 'initial');
    else if (Date.now() - cached.at > 5 * 60_000) load(t, 'silent');
    else scheduleRetry(t, cached.cards);
  }, [load, scheduleRetry]);

  // Mount: open the last tab, then load every tab in the background.
  useEffect(() => {
    showTopic(initialTopic);
    prefetchAllAiTabs();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Store updates (background loads, retries) land without a reload.
  useEffect(() => subscribeAiFeed((t) => {
    if (t !== topicRef.current) return;
    const e = getAiCards(t);
    if (e) { setEntry(e); setLoading(false); setError(null); }
  }), []);

  // Back from the background after a while: refresh quietly.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const e = getAiCards(topicRef.current);
      if (e && Date.now() - e.at > 10 * 60_000) load(topicRef.current, 'silent');
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [load]);

  const pickTopic = useCallback((t: AiTopic) => {
    if (t === topicRef.current) { webScroll[t] = 0; scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    try { localStorage.setItem(AI_TAB_KEY, t); } catch {}
    showTopic(t);
  }, [showTopic]);

  useEffect(() => {
    if (!tabs.some(t => t.topic === topic)) pickTopic(tabs[0]?.topic ?? 'breaking');
  }, [tabs, topic, pickTopic]);

  // ── Pull-to-refresh ─────────────────────────────────────────────────────
  const PULL_THRESHOLD = 80;
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const pullStartY = useRef<number | null>(null);
  const onTouchStart = useCallback((e: React.TouchEvent) => {
    const el = scrollRef.current;
    if (!el || el.scrollTop > 0 || refreshing) return;
    pullStartY.current = e.touches[0].clientY;
  }, [refreshing]);
  const onTouchMove = useCallback((e: React.TouchEvent) => {
    if (pullStartY.current == null) return;
    const dy = e.touches[0].clientY - pullStartY.current;
    if (dy > 0) setPull(Math.min(120, dy * 0.5));
    else { pullStartY.current = null; setPull(0); }
  }, []);
  const onTouchEnd = useCallback(async () => {
    if (pullStartY.current == null) return;
    const triggered = pull >= PULL_THRESHOLD;
    pullStartY.current = null;
    setPull(0);
    if (!triggered) return;
    setRefreshing(true);
    await load(topicRef.current, 'silent');
    setRefreshing(false);
  }, [pull, load]);

  const cards = useMemo(
    () => (entry?.cards ?? []).filter(c => activeSources[c.primary.sources?.[0]?.name ?? ''] !== false),
    [entry, activeSources],
  );

  // Apply a pending spot once the list is tall enough for it.
  useLayoutEffect(() => {
    const want = pendingTop.current;
    const el = scrollRef.current;
    if (want === null || !el) return;
    if (want === 0 || el.scrollHeight - el.clientHeight >= want) {
      el.scrollTop = want;
      pendingTop.current = null;
    } else if (!loading) {
      el.scrollTop = want; // as far as it goes
      pendingTop.current = null;
    }
  });
  const tabMeta = AI_TABS.find(t => t.topic === topic) ?? AI_TABS[1];

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: '#050507', color: '#fff', overflow: 'hidden' }}>
      {/* Header: title + the main feed's tabs */}
      <div style={{ flexShrink: 0, paddingTop: 'calc(env(safe-area-inset-top, 0px) + 12px)', background: '#050507' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 16px', marginBottom: 10 }}>
          <SparkleIcon color={VIOLET} size={18} />
          <div style={{ fontSize: 24, fontWeight: 800, letterSpacing: -0.3 }}>AI Feed</div>
        </div>
        <div style={{ display: 'flex', gap: 8, overflowX: 'auto', padding: '0 16px 10px', scrollbarWidth: 'none', WebkitOverflowScrolling: 'touch' }}>
          {tabs.map(t => {
            const on = t.topic === topic;
            return (
              <button
                key={t.topic}
                onClick={() => pickTopic(t.topic)}
                style={{
                  flexShrink: 0, cursor: 'pointer',
                  padding: '7px 14px', borderRadius: 20,
                  background: on ? '#fff' : 'rgba(255,255,255,0.06)',
                  border: on ? '1px solid transparent' : '1px solid rgba(255,255,255,0.12)',
                  color: on ? '#000' : 'rgba(255,255,255,0.6)',
                  fontSize: 13, fontWeight: 700, letterSpacing: 0.2,
                  fontFamily: 'inherit',
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>
      </div>

      {(pull > 0 || refreshing) && (
        <div style={{ display: 'flex', justifyContent: 'center', height: 28, alignItems: 'center', flexShrink: 0 }}>
          <div style={{
            width: 16, height: 16, borderRadius: '50%',
            border: '2px solid rgba(255,255,255,0.15)', borderTopColor: tabMeta.color,
            animation: refreshing ? 'aifspin 0.8s linear infinite' : 'none',
            transform: !refreshing ? `rotate(${(pull / PULL_THRESHOLD) * 360}deg)` : undefined,
          }} />
        </div>
      )}

      {loading && cards.length === 0 ? (
        <BigCardSkeleton />
      ) : error && cards.length === 0 ? (
        <CenteredError text={error} />
      ) : (
        <div
          ref={scrollRef}
          onScroll={e => {
            const top = e.currentTarget.scrollTop;
            if (pendingTop.current === null) webScroll[topicRef.current] = top;
            reportScroll(top);
          }}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          style={{
            flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
            WebkitOverflowScrolling: 'touch', overscrollBehaviorY: 'contain',
            padding: '4px 12px calc(env(safe-area-inset-bottom, 0px) + 110px)',
          }}
        >
          <div style={{ maxWidth: 620, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 18 }}>
            {cards.map(c => (
              <BigCard
                key={c.key}
                card={c}
                accent={AI_TABS.find(t => t.topic === c.category)?.color ?? tabMeta.color}
                onOpen={() => openArticle(c)}
              />
            ))}
            {cards.length === 0 ? (
              <div style={{ color: '#777', fontSize: 14, textAlign: 'center', padding: '80px 20px' }}>
                No stories here right now. Pull down to refresh.
              </div>
            ) : (
              <div style={{ color: '#555', fontSize: 12, textAlign: 'center', padding: '12px 0 4px' }}>You're all caught up</div>
            )}
          </div>
        </div>
      )}

      <style>{`
        @keyframes aifspin { to { transform: rotate(360deg); } }
        @keyframes aifPulse { 0%, 100% { opacity: 0.4; } 50% { opacity: 0.9; } }
        .aif-pulse { animation: aifPulse 1.4s ease-in-out infinite; }
        .aif-bigcard { transition: filter 0.18s ease, transform 0.18s ease; content-visibility: auto; contain-intrinsic-size: 600px; }
        .aif-bigcard:active { filter: brightness(0.9); transform: scale(0.995); }
      `}</style>
    </div>
  );
}

const webScroll: Record<string, number> = {};

// ── Big card: picture, headline, AI points ─────────────────────────────────
const BigCard = React.memo(function BigCard({ card, accent, onOpen }: {
  card: AiCard; accent: string; onOpen: () => void;
}) {
  const story = card.primary;
  // Try each same-story picture in turn before the fallback.
  const imgs = card.images?.length ? card.images : (card.imageUrl ? [card.imageUrl] : []);
  const [imgIdx, setImgIdx] = useState(0);
  const imgUri = imgs[imgIdx];
  const lead = story.sources?.[0]?.name ?? card.sources[0]?.name ?? '';
  const more = Math.max(0, card.sources.length - 1);
  const url = story.sources?.[0]?.url ?? '';
  const headline = decodeEntities(story.headline ?? '');
  const kicker = card.kicker && card.kicker.toLowerCase() !== lead.toLowerCase() ? card.kicker : '';
  const pointColor = lighten(accent, 0.25);
  return (
    <div
      className="aif-bigcard"
      role="button"
      onClick={onOpen}
      style={{
        borderRadius: 22, overflow: 'hidden', cursor: 'pointer',
        background: '#101017', border: '1px solid rgba(255,255,255,0.09)',
      }}
    >
      <div style={{ position: 'relative', width: '100%', aspectRatio: '5 / 3', maxHeight: 340, background: '#0b0b12' }}>
        <img
          src={imgUri || FALLBACK_IMG}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => { if (imgUri) setImgIdx(i => i + 1); }}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
        />
        <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(180deg, transparent 50%, rgba(0,0,0,0.75) 100%)' }} />
        <div style={{ position: 'absolute', left: 12, right: 12, bottom: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          {kicker ? (
            <div style={{
              background: accent, color: '#000', fontSize: 11, fontWeight: 800, letterSpacing: 0.6,
              padding: '4px 9px', borderRadius: 8, minWidth: 0,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>{kicker.toUpperCase()}</div>
          ) : <div />}
          <div style={{ color: 'rgba(255,255,255,0.85)', fontSize: 12, fontWeight: 600, flexShrink: 0 }}>{agoShort(card.newestAt)}</div>
        </div>
      </div>

      <div style={{ padding: '14px 16px 14px' }}>
        <div style={{ fontSize: 21, lineHeight: 1.32, fontWeight: 800, letterSpacing: -0.2, color: '#fff' }}>{headline}</div>
        <div style={{ color: 'rgba(255,255,255,0.5)', fontSize: 12.5, fontWeight: 600, marginTop: 6, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {lead}{more > 0 ? `  ·  +${more} ${more === 1 ? 'outlet' : 'outlets'}` : ''}
        </div>

        {/* Every card: the summary first, then the AI points once ready. */}
        {card.summary ? (
          <div style={{
            marginTop: 12, color: 'rgba(255,255,255,0.62)', fontSize: 15, lineHeight: 1.47,
            display: '-webkit-box', WebkitLineClamp: card.points ? 3 : 4, WebkitBoxOrient: 'vertical', overflow: 'hidden',
          }}>{card.summary}</div>
        ) : null}
        {card.points ? (
          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {card.points.map((p, i) => (
              <div key={i} style={{ display: 'flex', gap: 10 }}>
                <div style={{ width: 6, height: 6, borderRadius: 3, background: accent, marginTop: 8, flexShrink: 0 }} />
                <div style={{ flex: 1, color: 'rgba(255,255,255,0.86)', fontSize: 15, lineHeight: 1.47 }}>
                  <FactText text={p} color={pointColor} />
                </div>
              </div>
            ))}
          </div>
        ) : null}

        <div style={{ display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
          {url && (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={e => e.stopPropagation()}
              style={{
                display: 'flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 16,
                border: '1px solid rgba(255,255,255,0.14)', color: 'rgba(255,255,255,0.75)',
                fontSize: 12.5, fontWeight: 700, textDecoration: 'none',
              }}
            >
              Read at {lead || 'source'} ↗
            </a>
          )}
        </div>
      </div>
    </div>
  );
});

function BigCardSkeleton() {
  return (
    <div style={{ padding: '4px 12px', overflow: 'hidden' }}>
      <div style={{ maxWidth: 620, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 18 }}>
        {[0, 1].map(i => (
          <div key={i} className="aif-pulse" style={{ borderRadius: 22, overflow: 'hidden', background: '#101017', border: '1px solid rgba(255,255,255,0.06)' }}>
            <div style={{ aspectRatio: '5 / 3', maxHeight: 340, background: '#15151d' }} />
            <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ height: 20, width: '90%', borderRadius: 6, background: '#1c1c26' }} />
              <div style={{ height: 20, width: '60%', borderRadius: 6, background: '#1c1c26' }} />
              {[0, 1, 2].map(j => <div key={j} style={{ height: 14, width: '95%', borderRadius: 5, background: '#17171f' }} />)}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Atoms ────────────────────────────────────────────────────────────────────

function SparkleIcon({ color, size }: { color: string; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
      <path d="M12 0l1.5 5.5L19 7l-5.5 1.5L12 14l-1.5-5.5L5 7l5.5-1.5L12 0z M20 14l.8 2.7L23 17.5l-2.2.8L20 21l-.8-2.7L17 17.5l2.2-.8L20 14z" />
    </svg>
  );
}

function CenteredError({ text }: { text: string }) {
  return (
    <div style={{
      position: 'absolute', inset: 0,
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      gap: 8, color: '#ff8888', padding: 32, textAlign: 'center',
    }}>
      <div style={{ fontSize: 14, fontWeight: 600 }}>Couldn't load</div>
      <div style={{ color: '#666', fontSize: 12 }}>{text}</div>
    </div>
  );
}

// Tick-up number: animates from 0 → `to` over `dur` ms on mount.
import React from 'react';
import { FlexWidget, TextWidget, ImageWidget, ListWidget, type ImageWidgetSource, type ColorProp } from 'react-native-android-widget';
import { DEFAULT_CONFIG, WIDGET_TABS, tabFor, type WidgetConfig } from './widgetConfig';

export interface WidgetStory {
  id: string;
  headline: string;
  source: string;
  sourceCount: number;
  imageUrl: string;
  url: string;
  publishedAt: string;
  summary: string;
}

// ── Look ─────────────────────────────────────────────────────────────────────
const BG = '#0A0B12';
const DIVIDER = '#171A2B';
const CHIP_BG = '#1C1F31';
const META = '#7A8191';
const HEAD = '#F0F0F5';
const THUMB_BG = '#1A1D2E';

// ── Geometry (dp). The list scrolls; row height is set from the widget's size
// so ~4 compact rows (~5 headline rows) show at once. ─────────────────────────
const PAD_H = 12;
const PAD_TOP = 8;
const PAD_BOTTOM = 6;
const BAR_H = 24;
const BAR_GAP = 3;
const COMPACT_VISIBLE = 4;
const HEADLINE_VISIBLE = 5;
export const THUMB = 36;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const REFRESH_W = 24;
const HERO_TEXT_H = 5 + 34 + 2 + 13 + 5; // gap + 2-line headline + gap + meta + gap

function deepLink(s: WidgetStory): string {
  const payload = JSON.stringify({
    id: s.id, headline: s.headline, url: s.url,
    imageUrl: s.imageUrl, source: s.source, publishedAt: s.publishedAt, summary: s.summary,
  });
  return `ireaderpro://story?p=${encodeURIComponent(payload)}`;
}

function timeAgo(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function metaLine(s: WidgetStory): string {
  const time = timeAgo(s.publishedAt);
  if (s.sourceCount > 1) return time ? `${s.sourceCount} articles · ${time}` : `${s.sourceCount} articles`;
  if (s.source) return time ? `${s.source} · ${time}` : s.source;
  return time;
}



// ── Top bar: tab chips (or ‹ Tab › when too narrow) + refresh ────────────────
type ChipMode = 'full' | 'short' | 'cycle';

function chipWidth(label: string): number {
  return Math.ceil(label.length * 6.4) + 16;
}

function pickChipMode(inner: number): ChipMode {
  const budget = inner - REFRESH_W - 6;
  const need = (key: 'label' | 'short') =>
    WIDGET_TABS.reduce((sum, t) => sum + chipWidth(t[key]), 0) + 4 * (WIDGET_TABS.length - 1);
  if (need('label') <= budget) return 'full';
  if (need('short') <= budget) return 'short';
  return 'cycle';
}

function Chip({ topic, label, active, color }: { topic: string; label: string; active: boolean; color: ColorProp }) {
  return (
    <FlexWidget
      clickAction="TAB"
      clickActionData={{ tab: topic }}
      style={{
        height: 22, paddingHorizontal: 8, borderRadius: 11, marginRight: 4,
        backgroundColor: active ? CHIP_BG : BG,
        justifyContent: 'center', alignItems: 'center',
      }}
    >
      <TextWidget
        text={label}
        style={{ fontSize: 11, fontWeight: active ? '700' : '600', color: active ? color : META }}
      />
    </FlexWidget>
  );
}

function RefreshButton() {
  return (
    <FlexWidget
      clickAction="REFRESH"
      style={{
        width: REFRESH_W, height: REFRESH_W, borderRadius: 12, backgroundColor: CHIP_BG,
        alignItems: 'center', justifyContent: 'center', marginLeft: 6,
      }}
    >
      <TextWidget text="↻" style={{ fontSize: 14, fontWeight: '700', color: '#9AA0AE' }} />
    </FlexWidget>
  );
}

function TopBar({ cfg, inner }: { cfg: WidgetConfig; inner: number }) {
  const active = tabFor(cfg.tab);
  const idx = WIDGET_TABS.findIndex((t) => t.topic === active.topic);
  const prev = WIDGET_TABS[(idx + WIDGET_TABS.length - 1) % WIDGET_TABS.length];
  const next = WIDGET_TABS[(idx + 1) % WIDGET_TABS.length];
  const mode: ChipMode = cfg.showTabs ? pickChipMode(inner) : 'cycle';

  let left: React.ReactElement;
  if (!cfg.showTabs) {
    // Tab bar off: just the tab name. Tapping it steps to the next tab.
    left = (
      <FlexWidget
        clickAction="TAB"
        clickActionData={{ tab: next.topic }}
        style={{ flex: 1, height: BAR_H, flexDirection: 'row', alignItems: 'center' }}
      >
        <FlexWidget style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: active.color, marginRight: 7 }} />
        <TextWidget text={active.label} style={{ fontSize: 13, fontWeight: '700', color: HEAD }} />
      </FlexWidget>
    );
  } else if (mode === 'cycle') {
    left = (
      <FlexWidget style={{ flex: 1, height: BAR_H, flexDirection: 'row', alignItems: 'center' }}>
        <FlexWidget clickAction="TAB" clickActionData={{ tab: prev.topic }}
          style={{ width: 26, height: 22, alignItems: 'center', justifyContent: 'center' }}>
          <TextWidget text="‹" style={{ fontSize: 16, fontWeight: '700', color: META }} />
        </FlexWidget>
        <Chip topic={active.topic} label={active.label} active color={active.color} />
        <FlexWidget clickAction="TAB" clickActionData={{ tab: next.topic }}
          style={{ width: 26, height: 22, alignItems: 'center', justifyContent: 'center' }}>
          <TextWidget text="›" style={{ fontSize: 16, fontWeight: '700', color: META }} />
        </FlexWidget>
      </FlexWidget>
    );
  } else {
    left = (
      <FlexWidget style={{ flex: 1, height: BAR_H, flexDirection: 'row', alignItems: 'center' }}>
        {WIDGET_TABS.map((t) => (
          <Chip key={t.topic} topic={t.topic} label={mode === 'full' ? t.label : t.short}
            active={t.topic === active.topic} color={t.color} />
        ))}
      </FlexWidget>
    );
  }

  return (
    <FlexWidget style={{ flexDirection: 'row', width: 'match_parent', height: BAR_H, alignItems: 'center' }}>
      {left}
      <RefreshButton />
    </FlexWidget>
  );
}

// ── Rows ─────────────────────────────────────────────────────────────────────
function Divider() {
  return <FlexWidget style={{ height: 1, width: 'match_parent', backgroundColor: DIVIDER }} />;
}

function CompactRow({ story, first, rowH, img }: { story: WidgetStory; first: boolean; rowH: number; img?: string }) {
  return (
    <FlexWidget style={{ flexDirection: 'column', width: 'match_parent', height: rowH }}>
      {first ? <FlexWidget style={{ height: 1, width: 'match_parent' }} /> : <Divider />}
      <FlexWidget
        clickAction="OPEN_URI"
        clickActionData={{ uri: deepLink(story) }}
        style={{ flex: 1, flexDirection: 'row', width: 'match_parent', alignItems: 'center' }}
      >
        {/* Photo on the left; empty tile keeps headlines aligned when a story has none. */}
        <FlexWidget style={{ width: THUMB, height: THUMB, borderRadius: 7, marginRight: 10, backgroundColor: THUMB_BG }}>
          {img && (
            <ImageWidget
              image={img as ImageWidgetSource}
              imageWidth={THUMB}
              imageHeight={THUMB}
              radius={7}
              style={{ width: THUMB, height: THUMB }}
            />
          )}
        </FlexWidget>
        <FlexWidget style={{ flex: 1, flexDirection: 'column', justifyContent: 'center' }}>
          <TextWidget
            text={story.headline}
            maxLines={2}
            style={{ fontSize: 13, fontWeight: '700', color: HEAD }}
          />
          <TextWidget
            text={metaLine(story)}
            maxLines={1}
            style={{ fontSize: 10.5, fontWeight: '600', color: META, marginTop: 1 }}
          />
        </FlexWidget>
      </FlexWidget>
    </FlexWidget>
  );
}

function HeadlineRow({ story, first, rowH }: { story: WidgetStory; first: boolean; rowH: number }) {
  const time = timeAgo(story.publishedAt);
  return (
    <FlexWidget style={{ flexDirection: 'column', width: 'match_parent', height: rowH }}>
      {first ? <FlexWidget style={{ height: 1, width: 'match_parent' }} /> : <Divider />}
      <FlexWidget
        clickAction="OPEN_URI"
        clickActionData={{ uri: deepLink(story) }}
        style={{ flex: 1, flexDirection: 'row', width: 'match_parent', alignItems: 'center' }}
      >
        <FlexWidget style={{ flex: 1 }}>
          <TextWidget
            text={story.headline}
            maxLines={2}
            style={{ fontSize: 13, fontWeight: '600', color: HEAD }}
          />
        </FlexWidget>
        <FlexWidget style={{ width: 44, flexDirection: 'column', alignItems: 'flex-end', marginLeft: 8 }}>
          <TextWidget text={time} style={{ fontSize: 10.5, fontWeight: '600', color: META }} />
          {story.sourceCount > 1 && (
            <TextWidget text={`${story.sourceCount} art.`} style={{ fontSize: 9.5, color: META, marginTop: 1 }} />
          )}
        </FlexWidget>
      </FlexWidget>
    </FlexWidget>
  );
}

export function heroImageHeight(inner: number, area: number): number {
  // Leave room for at least one row under the hero before scrolling.
  return clamp(Math.min(Math.round(inner * 0.3), area - HERO_TEXT_H - 44), 56, 120);
}


function Hero({ story, inner, imgH, img }: { story: WidgetStory; inner: number; imgH: number; img?: string }) {
  return (
    <FlexWidget
      clickAction="OPEN_URI"
      clickActionData={{ uri: deepLink(story) }}
      style={{ flexDirection: 'column', width: 'match_parent', height: imgH + HERO_TEXT_H }}
    >
      <FlexWidget style={{ width: 'match_parent', height: imgH, borderRadius: 14, backgroundColor: THUMB_BG }}>
        {img && (
          <ImageWidget
            image={img as ImageWidgetSource}
            imageWidth={Math.round(inner)}
            imageHeight={imgH}
            radius={14}
            style={{ width: 'match_parent', height: imgH }}
          />
        )}
      </FlexWidget>
      <TextWidget
        text={story.headline}
        maxLines={2}
        style={{ fontSize: 14, fontWeight: '800', color: HEAD, marginTop: 5 }}
      />
      <TextWidget text={metaLine(story)} maxLines={1}
        style={{ fontSize: 10.5, fontWeight: '600', color: META, marginTop: 2 }} />
    </FlexWidget>
  );
}

// ── Widget ───────────────────────────────────────────────────────────────────
export interface NewsWidgetProps {
  stories: WidgetStory[];
  config?: WidgetConfig;
  width?: number;   // dp, from widgetInfo
  height?: number;  // dp, from widgetInfo
  loading?: boolean;
  error?: boolean;   // fetch failed and nothing cached
  images?: Record<string, string>; // key -> data: URI, see widgetData.loadImages
  updatedAt?: number;
}

/** Same geometry NewsWidget uses — widgetData needs it to size photos. */
export function widgetGeometry(width?: number, height?: number) {
  const W = width && width > 0 ? width : 320;
  const H = height && height > 0 ? height : 300;
  const inner = W - 2 * PAD_H;
  const area = H - PAD_TOP - PAD_BOTTOM - BAR_H - BAR_GAP; // list height
  return { inner, area, heroImgH: heroImageHeight(inner, area) };
}

export function NewsWidget({ stories, config, width, height, loading, error, images }: NewsWidgetProps) {
  const cfg = config ?? DEFAULT_CONFIG;
  const { inner, area, heroImgH } = widgetGeometry(width, height);
  const img = images ?? {};
  const tab = tabFor(cfg.tab);

  let body: React.ReactElement;
  if (stories.length === 0) {
    body = (
      <FlexWidget
        clickAction="OPEN_URI"
        clickActionData={{ uri: 'ireaderpro://feed' }}
        style={{ flex: 1, width: 'match_parent', justifyContent: 'center', alignItems: 'center' }}
      >
        <TextWidget
          text={loading ? `Loading ${tab.label}…` : error ? `Couldn't load ${tab.label} · tap ↻ to retry` : 'No stories yet · tap ↻'}
          style={{ fontSize: 13, color: '#5A6070' }}
        />
      </FlexWidget>
    );
  } else {
    // Everything below the tab bar is one scrolling list (hero included).
    const items: React.ReactElement[] = [];
    let rest = stories;
    if (cfg.style === 'hero') {
      const imgH = heroImgH;
      items.push(
        <FlexWidget key={`hero-${rest[0].id}`} style={{ width: 'match_parent', height: imgH + HERO_TEXT_H }}>
          <Hero story={rest[0]} inner={inner} imgH={imgH} img={img[`h:${rest[0].id}`]} />
        </FlexWidget>,
      );
      rest = rest.slice(1);
    }
    const headlines = cfg.style === 'headlines';
    const rowH = headlines
      ? clamp(Math.floor(area / HEADLINE_VISIBLE), 36, 50)
      : clamp(Math.floor(area / COMPACT_VISIBLE), 44, 58);
    rest.forEach((s, i) => {
      const first = i === 0 && items.length === 0;
      items.push(headlines
        ? <HeadlineRow key={s.id} story={s} first={first} rowH={rowH} />
        : <CompactRow key={s.id} story={s} first={first} rowH={rowH} img={img[`t:${s.id}`]} />);
    });
    body = <ListWidget style={{ height: area, width: 'match_parent' }}>{items}</ListWidget>;
  }

  return (
    <FlexWidget
      style={{
        height: 'match_parent',
        width: 'match_parent',
        backgroundColor: BG,
        borderRadius: 24,
        paddingHorizontal: PAD_H,
        paddingTop: PAD_TOP,
        paddingBottom: PAD_BOTTOM,
        flexDirection: 'column',
      }}
    >
      <TopBar cfg={cfg} inner={inner} />
      <FlexWidget style={{ height: BAR_GAP, width: 'match_parent' }} />
      {body}
    </FlexWidget>
  );
}

import React from 'react';
import { FlexWidget, TextWidget, ImageWidget, ListWidget, type ImageWidgetSource } from 'react-native-android-widget';

// Top 5 of each topic in one scrolling list, photo on the left, no tabs. Layout follows the
// original widget (PR 72), which drew fine on the phone; the Dec 24 versions
// with fixed-height list rows never finished drawing there.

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

// Shown faintly in the header so we can tell which build drew the widget.
export const WIDGET_BUILD = 'v359';

const BG = '#0A0B12';
const DIVIDER = '#16182A';
const META_COLOR = '#8A90A0';
const THUMB_BG = '#1A1D2E';
export const THUMB = 54;
const LOGO = require('../assets/header-logo.png');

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

function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return 'Good Morning';
  if (h < 17) return 'Good Afternoon';
  return 'Good Evening';
}

function metaLine(s: WidgetStory): string {
  const time = timeAgo(s.publishedAt);
  if (s.sourceCount > 1) return time ? `${s.sourceCount} articles  ·  ${time}` : `${s.sourceCount} articles`;
  if (s.source) return time ? `${s.source}  ·  ${time}` : s.source;
  return time;
}

function Row({ story, showDivider, img }: { story: WidgetStory; showDivider: boolean; img?: string }) {
  return (
    <FlexWidget style={{ flexDirection: 'column', width: 'match_parent' }}>
      {showDivider && (
        <FlexWidget style={{ height: 1, width: 'match_parent', backgroundColor: DIVIDER, marginVertical: 1 }} />
      )}
      <FlexWidget
        clickAction="OPEN_URI"
        clickActionData={{ uri: deepLink(story) }}
        style={{ flexDirection: 'row', width: 'match_parent', paddingVertical: 9, alignItems: 'center' }}
      >
        {/* Photo on the left; an empty tile keeps headlines lined up. */}
        <FlexWidget
          style={{ width: THUMB, height: THUMB, borderRadius: 9, marginRight: 12, backgroundColor: THUMB_BG }}
        >
          {img ? (
            <ImageWidget
              image={img as ImageWidgetSource}
              imageWidth={THUMB}
              imageHeight={THUMB}
              radius={9}
              style={{ width: THUMB, height: THUMB }}
            />
          ) : (
            <TextWidget text="" style={{ width: THUMB, height: THUMB }} />
          )}
        </FlexWidget>

        {/* Article count and time above the headline. */}
        <FlexWidget style={{ flex: 1, flexDirection: 'column' }}>
          <TextWidget
            text={metaLine(story)}
            maxLines={1}
            style={{ fontSize: 12, fontWeight: '500', color: META_COLOR, marginBottom: 3 }}
          />
          <TextWidget
            text={story.headline}
            maxLines={2}
            style={{ fontSize: 15, fontWeight: '700', color: '#F0F0F5' }}
          />
        </FlexWidget>
      </FlexWidget>
    </FlexWidget>
  );
}

function SectionHeader({ label, color, first }: { label: string; color: string; first: boolean }) {
  return (
    <FlexWidget
      clickAction="OPEN_URI"
      clickActionData={{ uri: 'ireaderpro://feed' }}
      style={{ flexDirection: 'row', width: 'match_parent', alignItems: 'center', paddingTop: first ? 6 : 14, paddingBottom: 2 }}
    >
      <FlexWidget style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color as `#${string}`, marginRight: 8 }} />
      <TextWidget text={label.toUpperCase()} style={{ fontSize: 12, fontWeight: '800', color: color as `#${string}`, letterSpacing: 0.8 }} />
    </FlexWidget>
  );
}

export interface NewsSection { topic: string; label: string; color: string; stories: WidgetStory[]; }

export interface NewsWidgetProps {
  sections: NewsSection[];
  images?: Record<string, string>; // story id -> data: URI (see widgetData.loadImages)
  loading?: boolean;
  error?: boolean;
  updatedAt?: number;
}

export function NewsWidget({ sections, images, loading, error }: NewsWidgetProps) {
  const img = images ?? {};
  const rows: React.ReactElement[] = [];
  sections.forEach((sec, si) => {
    rows.push(<SectionHeader key={`h-${sec.topic}`} label={sec.label} color={sec.color} first={si === 0} />);
    sec.stories.forEach((s, i) => rows.push(<Row key={`${sec.topic}-${s.id}`} story={s} showDivider={i > 0} img={img[s.id]} />));
  });
  return (
    <FlexWidget
      style={{
        height: 'match_parent',
        width: 'match_parent',
        backgroundColor: BG,
        borderRadius: 28,
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: 8,
        flexDirection: 'column',
      }}
    >
      {/* Header */}
      <FlexWidget style={{ flexDirection: 'row', width: 'match_parent', alignItems: 'center', marginBottom: 10 }}>
        <FlexWidget
          clickAction="OPEN_URI"
          clickActionData={{ uri: 'ireaderpro://feed' }}
          style={{ flexDirection: 'row', alignItems: 'center', flex: 1 }}
        >
          <FlexWidget
            style={{
              width: 34, height: 34, borderRadius: 17, backgroundColor: '#1C1E30',
              alignItems: 'center', justifyContent: 'center', marginRight: 10,
            }}
          >
            <ImageWidget image={LOGO} imageWidth={20} imageHeight={20} style={{ width: 20, height: 20 }} />
          </FlexWidget>
          <TextWidget text={greeting()} style={{ fontSize: 17, fontWeight: '700', color: '#FFFFFF' }} />
          <TextWidget text={`  ${WIDGET_BUILD}`} style={{ fontSize: 9, color: '#3A3F50' }} />
        </FlexWidget>
        <FlexWidget
          clickAction="REFRESH"
          style={{
            width: 32, height: 32, borderRadius: 16, backgroundColor: '#1C1E30',
            alignItems: 'center', justifyContent: 'center',
          }}
        >
          <TextWidget text="↺" style={{ fontSize: 16, fontWeight: '700', color: '#9AA0AE' }} />
        </FlexWidget>
      </FlexWidget>

      <FlexWidget style={{ height: 1, width: 'match_parent', backgroundColor: DIVIDER, marginBottom: 2 }} />

      {rows.length === 0 ? (
        <FlexWidget
          clickAction="OPEN_URI"
          clickActionData={{ uri: 'ireaderpro://feed' }}
          style={{ flex: 1, width: 'match_parent', justifyContent: 'center', alignItems: 'center' }}
        >
          <TextWidget
            text={loading ? 'Loading…' : error ? "Couldn't load news · tap ↺ to retry" : 'Tap to open iReader'}
            style={{ fontSize: 14, color: '#5A6070' }}
          />
        </FlexWidget>
      ) : (
        <ListWidget style={{ height: 'match_parent', width: 'match_parent' }}>
          {rows}
        </ListWidget>
      )}
    </FlexWidget>
  );
}

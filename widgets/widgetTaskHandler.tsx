import React from 'react';
import type { WidgetTaskHandlerProps } from 'react-native-android-widget';
import { NewsWidget } from './NewsWidget';
import { cachedImages, fetchFeed, loadImages, readFeedCache } from './widgetData';

type Render = WidgetTaskHandlerProps['renderWidget'];
const TOPIC = 'breaking';

// Every path ends in a final draw: stories, or a visible "Couldn't load" — never
// an endless "Loading…". Budget: feed 13 s + photos 6.5 s, inside the 30 s task.
export async function paintNews(render: Render, forceFetch = true): Promise<void> {
  const cached = await readFeedCache(TOPIC);
  render(<NewsWidget stories={cached?.stories ?? []} images={cached ? cachedImages(cached.stories) : undefined} loading={!cached} />);
  const recent = cached && Date.now() - cached.at < 10 * 60 * 1000;
  const fresh = !forceFetch && recent ? null : await fetchFeed(TOPIC);
  const data = fresh ?? cached;
  if (!data) {
    render(<NewsWidget stories={[]} error />);
    return;
  }
  const images = await loadImages(data.stories);
  render(<NewsWidget stories={data.stories} images={images} updatedAt={data.at} />);
}

export async function widgetTaskHandler(props: WidgetTaskHandlerProps): Promise<void> {
  const { widgetAction, renderWidget, clickAction } = props;
  switch (widgetAction) {
    case 'WIDGET_ADDED':
    case 'WIDGET_UPDATE':
      await paintNews(renderWidget, true);
      break;
    case 'WIDGET_RESIZED':
      await paintNews(renderWidget, false);
      break;
    case 'WIDGET_CLICK':
      // Story/header taps use OPEN_URI (handled natively); only refresh lands here.
      if (clickAction === 'REFRESH') await paintNews(renderWidget, true);
      break;
    default:
      break;
  }
}

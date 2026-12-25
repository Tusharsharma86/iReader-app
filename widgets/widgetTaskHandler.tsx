import React from 'react';
import type { WidgetTaskHandlerProps } from 'react-native-android-widget';
import { NewsWidget } from './NewsWidget';
import { allStories, cachedImages, fetchAllSections, loadImages, readAllCached } from './widgetData';

type Render = WidgetTaskHandlerProps['renderWidget'];

// Every path ends in a final draw: stories, or a visible "Couldn't load" — never
// an endless "Loading…". Budget: feeds 13 s (in parallel) + photos 6.5 s, inside
// the 30 s task.
export async function paintNews(render: Render, fetchFresh = true): Promise<void> {
  const cached = await readAllCached();
  render(<NewsWidget sections={cached} images={cachedImages(allStories(cached))} loading={cached.length === 0} />);
  const sections = fetchFresh ? await fetchAllSections() : cached;
  if (sections.length === 0) {
    render(<NewsWidget sections={[]} error />);
    return;
  }
  const images = await loadImages(allStories(sections));
  render(<NewsWidget sections={sections} images={images} />);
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

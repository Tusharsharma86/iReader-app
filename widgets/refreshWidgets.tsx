import React from 'react';
import { Platform } from 'react-native';
import { requestWidgetUpdate } from 'react-native-android-widget';
import { NewsWidget } from './NewsWidget';
import { loadConfig } from './widgetConfig';
import { fetchFeed, loadImages, readFeedCache } from './widgetData';

// Redraw every placed iReader widget. Called when the app opens, so an app
// update shows the new widget layout right away instead of after the next
// 30-minute system refresh.
export function refreshWidgets(): void {
  if (Platform.OS !== 'android') return;
  requestWidgetUpdate({
    widgetName: 'News',
    renderWidget: async (info) => {
      const cfg = await loadConfig(info.widgetId);
      const data = (await fetchFeed(cfg.tab)) ?? (await readFeedCache(cfg.tab));
      const images = data ? await loadImages(data.stories, cfg, info.width, info.height) : {};
      return (
        <NewsWidget stories={data?.stories ?? []} config={cfg} width={info.width} height={info.height}
          error={!data} images={images} />
      );
    },
  }).catch(() => {});
}

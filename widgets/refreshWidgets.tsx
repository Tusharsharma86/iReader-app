import React from 'react';
import { Platform } from 'react-native';
import { requestWidgetUpdate } from 'react-native-android-widget';
import { NewsWidget } from './NewsWidget';
import { fetchFeed, loadImages, readFeedCache } from './widgetData';

// Redraw every placed iReader widget. Called when the app opens, so an app
// update shows the new widget layout right away instead of after the next
// 30-minute system refresh.
export function refreshWidgets(): void {
  if (Platform.OS !== 'android') return;
  (async () => {
    const data = (await fetchFeed('breaking')) ?? (await readFeedCache('breaking'));
    const images = data ? await loadImages(data.stories) : {};
    await requestWidgetUpdate({
      widgetName: 'News',
      renderWidget: () => <NewsWidget stories={data?.stories ?? []} images={images} error={!data} />,
    });
  })().catch(() => {});
}

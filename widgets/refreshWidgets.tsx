import React from 'react';
import { Platform } from 'react-native';
import { requestWidgetUpdate } from 'react-native-android-widget';
import { NewsWidget } from './NewsWidget';
import { allStories, fetchAllSections, loadImages } from './widgetData';

// Redraw every placed iReader widget. Called when the app opens, so an app
// update shows the new widget layout right away instead of after the next
// 30-minute system refresh.
export function refreshWidgets(): void {
  if (Platform.OS !== 'android') return;
  (async () => {
    const sections = await fetchAllSections();
    const images = await loadImages(allStories(sections));
    await requestWidgetUpdate({
      widgetName: 'News',
      renderWidget: () => <NewsWidget sections={sections} images={images} error={sections.length === 0} />,
    });
  })().catch(() => {});
}

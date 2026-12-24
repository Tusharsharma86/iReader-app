import React from 'react';
import type { WidgetTaskHandlerProps } from 'react-native-android-widget';
import { NewsWidget } from './NewsWidget';
import { WIDGET_TABS, deleteConfig, loadConfig, saveConfig, type WidgetConfig } from './widgetConfig';
import { cachedImages, fetchFeed, loadImages, readFeedCache } from './widgetData';

type Render = WidgetTaskHandlerProps['renderWidget'];

// Every path ends in a final draw: stories, or a visible "Couldn't load" — never
// an endless "Loading…". Budget: feed 12 s + photos 6 s, inside the 30 s task.
async function paint(render: Render, cfg: WidgetConfig, width: number, height: number, forceFetch = true) {
  const cached = await readFeedCache(cfg.tab);
  render(
    <NewsWidget stories={cached?.stories ?? []} config={cfg} width={width} height={height}
      loading={!cached} images={cached ? cachedImages(cached.stories, cfg, width, height) : undefined} />,
  );
  const recent = cached && Date.now() - cached.at < 10 * 60 * 1000;
  const fresh = !forceFetch && recent ? null : await fetchFeed(cfg.tab);
  const data = fresh ?? cached;
  if (!data) {
    render(<NewsWidget stories={[]} config={cfg} width={width} height={height} error />);
    return;
  }
  const images = await loadImages(data.stories, cfg, width, height);
  render(<NewsWidget stories={data.stories} config={cfg} width={width} height={height} images={images} updatedAt={data.at} />);
}

export async function widgetTaskHandler(props: WidgetTaskHandlerProps): Promise<void> {
  const { widgetAction, widgetInfo, renderWidget, clickAction, clickActionData } = props;
  const { widgetId, width, height } = widgetInfo;

  switch (widgetAction) {
    case 'WIDGET_ADDED':
    case 'WIDGET_UPDATE':
    case 'WIDGET_RESIZED': {
      const cfg = await loadConfig(widgetId);
      await paint(renderWidget, cfg, width, height, widgetAction !== 'WIDGET_RESIZED');
      break;
    }
    case 'WIDGET_CLICK': {
      // Story/empty-state taps use OPEN_URI (handled natively).
      if (clickAction === 'TAB') {
        const tab = String((clickActionData as { tab?: string } | undefined)?.tab ?? '');
        if (!WIDGET_TABS.some((t) => t.topic === tab)) break;
        const cfg = { ...(await loadConfig(widgetId)), tab };
        await saveConfig(widgetId, cfg); // remember last chosen tab
        await paint(renderWidget, cfg, width, height, false);
      } else if (clickAction === 'REFRESH') {
        const cfg = await loadConfig(widgetId);
        await paint(renderWidget, cfg, width, height, true);
      }
      break;
    }
    case 'WIDGET_DELETED':
      await deleteConfig(widgetId);
      break;
    default:
      break;
  }
}

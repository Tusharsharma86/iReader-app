import React from 'react';
import type { WidgetTaskHandlerProps } from 'react-native-android-widget';
import { NewsWidget } from './NewsWidget';
import { WIDGET_TABS, deleteConfig, loadConfig, saveConfig, type WidgetConfig } from './widgetConfig';
import { fetchFeed, readFeedCache } from './widgetData';

type Render = WidgetTaskHandlerProps['renderWidget'];

// Paint cached stories at once (widget never blank), then fetch and repaint.
async function paint(render: Render, cfg: WidgetConfig, width: number, height: number, forceFetch = true) {
  const cached = await readFeedCache(cfg.tab);
  render(
    <NewsWidget stories={cached?.stories ?? []} config={cfg} width={width} height={height}
      loading={!cached} updatedAt={cached?.at} />,
  );
  if (!forceFetch && cached && Date.now() - cached.at < 10 * 60 * 1000) return;
  const fresh = await fetchFeed(cfg.tab);
  if (fresh) {
    render(<NewsWidget stories={fresh.stories} config={cfg} width={width} height={height} updatedAt={fresh.at} />);
  } else if (!cached) {
    render(<NewsWidget stories={[]} config={cfg} width={width} height={height} />);
  }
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

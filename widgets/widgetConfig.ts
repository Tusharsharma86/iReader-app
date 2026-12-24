import AsyncStorage from '@react-native-async-storage/async-storage';

export type WidgetStyle = 'compact' | 'hero' | 'headlines';

export interface WidgetTab {
  topic: string;
  label: string;
  short: string;
  color: `#${string}`;
}

// Same tabs (and order/colors) as the main feed in app/index.tsx.
export const WIDGET_TABS: WidgetTab[] = [
  { topic: 'breaking',       label: 'Breaking', short: 'Breaking', color: '#FF5555' },
  { topic: 'technology',     label: 'Tech',     short: 'Tech',     color: '#4A90D9' },
  { topic: 'india-politics', label: 'India',    short: 'India',    color: '#FF9500' },
  { topic: 'geopolitics',    label: 'World',    short: 'World',    color: '#4ECDC4' },
  { topic: 'markets',        label: 'Markets',  short: 'Mkts',     color: '#22C55E' },
  { topic: 'business',       label: 'Business', short: 'Biz',      color: '#A29BFE' },
];

export const WIDGET_STYLES: Array<{ key: WidgetStyle; label: string; blurb: string }> = [
  { key: 'compact',   label: 'Compact list',   blurb: 'Small rows and photos, ~4 at once, scrolls' },
  { key: 'hero',      label: 'Hero + list',    blurb: 'Top story with big photo, rest scrolls below' },
  { key: 'headlines', label: 'Headlines only', blurb: 'Text only, ~5 at once, scrolls' },
];

export interface WidgetConfig {
  style: WidgetStyle;
  tab: string;        // topic of the tab shown now (tap chips to change)
  showTabs: boolean;  // tab chip bar on/off
}

export const DEFAULT_CONFIG: WidgetConfig = { style: 'compact', tab: 'breaking', showTabs: true };

const key = (widgetId: number) => `@widget_cfg_v1_${widgetId}`;

export function tabFor(topic: string): WidgetTab {
  return WIDGET_TABS.find((t) => t.topic === topic) ?? WIDGET_TABS[0];
}

export function normalizeConfig(raw: unknown): WidgetConfig {
  const r = (raw ?? {}) as Partial<WidgetConfig>;
  const style: WidgetStyle = r.style === 'hero' || r.style === 'headlines' ? r.style : 'compact';
  const tab = WIDGET_TABS.some((t) => t.topic === r.tab) ? String(r.tab) : DEFAULT_CONFIG.tab;
  const showTabs = typeof r.showTabs === 'boolean' ? r.showTabs : true;
  return { style, tab, showTabs };
}

export async function loadConfig(widgetId: number): Promise<WidgetConfig> {
  try {
    const raw = await AsyncStorage.getItem(key(widgetId));
    return normalizeConfig(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export async function saveConfig(widgetId: number, cfg: WidgetConfig): Promise<void> {
  try { await AsyncStorage.setItem(key(widgetId), JSON.stringify(normalizeConfig(cfg))); } catch {}
}

export async function deleteConfig(widgetId: number): Promise<void> {
  try { await AsyncStorage.removeItem(key(widgetId)); } catch {}
}

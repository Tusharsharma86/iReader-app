import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { requestWidgetUpdateById, type WidgetConfigurationScreenProps } from 'react-native-android-widget';
import { NewsWidget } from './NewsWidget';
import {
  DEFAULT_CONFIG, WIDGET_STYLES, WIDGET_TABS, loadConfig, saveConfig, type WidgetConfig,
} from './widgetConfig';
import { cachedImages, fetchFeed, loadImages, readFeedCache } from './widgetData';

// Opens when the widget is added, and from long-press → Settings (Android 12+).
export function WidgetConfigScreen({ widgetInfo, renderWidget, setResult }: WidgetConfigurationScreenProps) {
  const [cfg, setCfg] = useState<WidgetConfig>(DEFAULT_CONFIG);
  const [saving, setSaving] = useState(false);
  const { widgetId, widgetName, width, height } = widgetInfo;

  useEffect(() => { loadConfig(widgetId).then(setCfg).catch(() => {}); }, [widgetId]);

  async function save() {
    if (saving) return;
    setSaving(true);
    await saveConfig(widgetId, cfg);
    const cached = await readFeedCache(cfg.tab);
    renderWidget(
      <NewsWidget stories={cached?.stories ?? []} config={cfg} width={width} height={height} loading={!cached}
        images={cached ? cachedImages(cached.stories, cfg, width, height) : undefined} />,
    );
    setResult('ok');
    // Fresh stories + photos for the chosen tab, after the screen closes.
    const data = (await fetchFeed(cfg.tab)) ?? cached;
    const images = data ? await loadImages(data.stories, cfg, width, height) : {};
    requestWidgetUpdateById({
      widgetName, widgetId,
      renderWidget: (info) => (
        <NewsWidget stories={data?.stories ?? []} config={cfg} width={info.width} height={info.height}
          error={!data} images={images} />
      ),
    }).catch(() => {});
  }

  return (
    <View style={s.root}>
      <ScrollView contentContainerStyle={s.scroll}>
        <Text style={s.title}>iReader widget</Text>

        <Text style={s.section}>Style</Text>
        {WIDGET_STYLES.map((st) => {
          const on = cfg.style === st.key;
          return (
            <Pressable key={st.key} onPress={() => setCfg({ ...cfg, style: st.key })}
              style={[s.card, on && s.cardOn]}>
              <View style={[s.radio, on && s.radioOn]} />
              <View style={{ flex: 1 }}>
                <Text style={s.cardTitle}>{st.label}</Text>
                <Text style={s.cardBlurb}>{st.blurb}</Text>
              </View>
            </Pressable>
          );
        })}

        <Text style={s.section}>Tab</Text>
        <View style={s.chips}>
          {WIDGET_TABS.map((t) => {
            const on = cfg.tab === t.topic;
            return (
              <Pressable key={t.topic} onPress={() => setCfg({ ...cfg, tab: t.topic })}
                style={[s.chip, on && { borderColor: t.color, backgroundColor: '#1C1F31' }]}>
                <Text style={[s.chipText, on && { color: t.color }]}>{t.label}</Text>
              </Pressable>
            );
          })}
        </View>

        <View style={s.switchRow}>
          <View style={{ flex: 1 }}>
            <Text style={s.cardTitle}>Tab bar on widget</Text>
            <Text style={s.cardBlurb}>Tap a tab on the widget to switch feed</Text>
          </View>
          <Switch value={cfg.showTabs} onValueChange={(v) => setCfg({ ...cfg, showTabs: v })} />
        </View>
      </ScrollView>

      <View style={s.footer}>
        <Pressable onPress={() => setResult('cancel')} style={[s.btn, s.btnGhost]}>
          <Text style={s.btnGhostText}>Cancel</Text>
        </Pressable>
        <Pressable onPress={save} style={[s.btn, s.btnPrimary]}>
          <Text style={s.btnPrimaryText}>{saving ? 'Saving…' : 'Save'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0A0B12' },
  scroll: { padding: 20, paddingTop: 48 },
  title: { color: '#FFFFFF', fontSize: 22, fontWeight: '800', marginBottom: 8 },
  section: { color: '#7A8191', fontSize: 12, fontWeight: '700', letterSpacing: 0.6, marginTop: 20, marginBottom: 10, textTransform: 'uppercase' },
  card: { flexDirection: 'row', alignItems: 'center', padding: 14, borderRadius: 14, backgroundColor: '#12141F', borderWidth: 1, borderColor: '#12141F', marginBottom: 8 },
  cardOn: { borderColor: '#4A90D9', backgroundColor: '#161A2A' },
  radio: { width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: '#3A4050', marginRight: 12 },
  radioOn: { borderColor: '#4A90D9', backgroundColor: '#4A90D9' },
  cardTitle: { color: '#F0F0F5', fontSize: 15, fontWeight: '700' },
  cardBlurb: { color: '#7A8191', fontSize: 12, marginTop: 2 },
  chips: { flexDirection: 'row', flexWrap: 'wrap' },
  chip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 18, borderWidth: 1, borderColor: '#262A3D', marginRight: 8, marginBottom: 8 },
  chipText: { color: '#9AA0AE', fontSize: 13, fontWeight: '700' },
  switchRow: { flexDirection: 'row', alignItems: 'center', marginTop: 20, padding: 14, borderRadius: 14, backgroundColor: '#12141F' },
  footer: { flexDirection: 'row', padding: 16, gap: 10, borderTopWidth: 1, borderTopColor: '#171A2B' },
  btn: { flex: 1, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
  btnGhost: { backgroundColor: '#1C1F31' },
  btnGhostText: { color: '#C8CCD6', fontSize: 15, fontWeight: '700' },
  btnPrimary: { backgroundColor: '#4A90D9' },
  btnPrimaryText: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
});

import { registerRootComponent } from 'expo';
import { registerWidgetTaskHandler, registerWidgetConfigurationScreen } from 'react-native-android-widget';

import App from './App';
import { widgetTaskHandler } from './widgets/widgetTaskHandler';
import { WidgetConfigScreen } from './widgets/WidgetConfigScreen';

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
registerRootComponent(App);

// Headless handler that renders/refreshes the Android home-screen widget.
registerWidgetTaskHandler(widgetTaskHandler);

// Widget settings screen (style, tab, tab bar) — on add and long-press → Settings.
registerWidgetConfigurationScreen(WidgetConfigScreen);

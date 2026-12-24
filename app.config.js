const appJson = require('./app.json');
const config = appJson.expo;

if (process.env.APP_VARIANT === 'development') {
  config.name = 'iReader Dev';
  config.android.package = 'com.tushar.ireaderpro2.dev';
}

// Home Screen widget: make it configurable (style / tab / tab bar). Done here,
// not in app.json, which stays untouched. 'reconfigurable' opens the settings
// screen when the widget is added and from long-press → Settings later.
for (const plugin of config.plugins || []) {
  if (Array.isArray(plugin) && plugin[0] === 'react-native-android-widget' && plugin[1]) {
    for (const w of plugin[1].widgets || []) {
      if (w.name === 'News') {
        w.widgetFeatures = 'reconfigurable';
        w.description = 'Compact headlines with Breaking, Tech, India, World, Markets and Business tabs';
        w.previewImage = './assets/widget-preview.png'; // what the widget picker shows
      }
    }
  }
}

module.exports = { expo: config };

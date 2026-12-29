const appJson = require('./app.json');
const config = appJson.expo;

if (process.env.APP_VARIANT === 'development') {
  config.name = 'iReader Dev';
  config.android.package = 'com.tushar.ireaderpro2.dev';
}

// Home Screen widget picker text and preview. Done here, not in app.json,
// which stays untouched.
for (const plugin of config.plugins || []) {
  if (Array.isArray(plugin) && plugin[0] === 'react-native-android-widget' && plugin[1]) {
    for (const w of plugin[1].widgets || []) {
      if (w.name === 'News') {
        w.description = 'Top 5 from Breaking, Tech, India, World, Markets and Business';
        w.previewImage = './assets/widget-preview.png'; // what the widget picker shows
      }
    }
  }
}

// Lets AptLauncher read settings, history and follows.
config.plugins.push('./plugins/withLauncherShare.js');

module.exports = { expo: config };

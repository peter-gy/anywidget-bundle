import { createAnyWidgetBundleEntry } from "./entry";
import { loadAnyWidgetBundleApp } from "./runtime";

// Vite replaces the app path. The plugin replaces the other two after chunk
// generation, when the module digests and the static graph are known. The entry
// is embedded in the widget while the app graph is fetched through Python.
declare const __ANYWIDGET_BUNDLE_APP_MODULE__: string;

declare const __ANYWIDGET_BUNDLE_ID__: string;

declare const __ANYWIDGET_BUNDLE_PRELOAD__: string;

const bundle = {
  id: __ANYWIDGET_BUNDLE_ID__,
  app: __ANYWIDGET_BUNDLE_APP_MODULE__,
  // A minifier can fold a split of the placeholder. It cannot fold a match.
  preload: __ANYWIDGET_BUNDLE_PRELOAD__.match(/[^,]+/g) ?? [],
};

export default createAnyWidgetBundleEntry((model, signal) =>
  loadAnyWidgetBundleApp(model, bundle, signal),
);

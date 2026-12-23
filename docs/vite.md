# Vite API

## `anywidgetBundle(options)`

Returns a Vite plugin that builds a bundle app into a lean anywidget frontend module and a manifest-backed JavaScript graph.

Use Vite 8, Vite+ 0.2.4, or Vite+ 0.3.2 with Node.js 20.19 or newer.

```ts
import anywidgetBundle from "anywidget-bundle";

anywidgetBundle({
  app: "./src/widget.ts",
  outDir: "./src/my_widget/static",
  devEntry: "/@my-widget/entry",
  output: {
    entry: "index.js",
    app: "chunks/app.js",
    style: "widget.css",
  },
});
```

### Options

| Name       | Type     | Default                    | Behavior                                                        |
| ---------- | -------- | -------------------------- | --------------------------------------------------------------- |
| `app`      | `string` | required                   | Vite module ID whose default export is a bundle app or factory. |
| `outDir`   | `string` | required                   | Artifact directory for the production build.                    |
| `devEntry` | `string` | `/@anywidget-bundle/entry` | Absolute Vite path used by the Python development URL.          |
| `output`   | `object` | `{}`                       | Overrides production entry, app, and stylesheet paths.          |

`outDir` may be beneath or outside the Vite root. It cannot resolve to the Vite root or one of its ancestors.

`output.entry`, `output.app`, and `output.style` default to `index.js`, `chunks/app.js`, and `widget.css`. Entry and app paths use `.js` or `.mjs`. The style path uses `.css`. The final segment requires a filename before its extension.

Each slash-separated artifact path segment must match `[A-Za-z0-9._-]+`. Segments cannot be `.`, `..`, end in a dot, or use the case-insensitive Windows reserved basenames `CON`, `PRN`, `AUX`, `NUL`, `COM1` through `COM9`, and `LPT1` through `LPT9`. Paths are compared after ASCII lowercase conversion, so case aliases and file-directory overlaps are collisions.

Split chunks are emitted beside `output.app` as opaque `chunk-[hash]` files and reuse the app entry's extension.

### Output

A production build emits:

- `index.js`, a small anywidget frontend module
- `anywidget.json`, the versioned artifact manifest
- `chunks/app.js`, the application entry
- opaque `chunks/chunk-[hash].js` files from the application graph
- `widget.css` when the application imports CSS

The manifest records the build id, bootstrap, stylesheet, app entry, and complete JavaScript module allowlist. `modules` maps each path to the SHA-256 digest of its source:

```json
{
  "version": 2,
  "id": "9f2c4e0b7a1d83565be0c7f41a92d86e3b5f0c1d7e84a92660f1b3d5c7e9a012",
  "entry": "index.js",
  "style": "widget.css",
  "app": "chunks/app.js",
  "modules": {
    "chunks/app.js": "3a7bd3e2360a3d29eea436fcfb7e44c735d117c42d1c1835420b6b9942dd4f1b",
    "chunks/chunk-D7K4.js": "b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c"
  }
}
```

`id` is a digest of the bootstrap and every module. The bootstrap embeds the same id, and models on a page share modules when their ids match.

The bootstrap is embedded in the widget. The first model on a page requests the app entry and its complete static relative dependency graph from Python. Imported assets are inlined, and imported CSS is combined into the configured stylesheet.

Keep assets beside the application and import them through relative paths. Production builds reject a nonempty Vite `public` directory because its host-relative URLs cannot be served from the wheel. Set `publicDir: false` when that directory belongs to another application.

Literal relative dynamic imports join the same module graph and request their chunks when the import expression runs:

```ts
const { renderPanel } = await import("./panel");
```

Static relative dependencies load before their importers. HTTP imports remain browser imports. Computed dynamic imports remain native browser imports, so their runtime value must be a browser-resolvable URL.

Source requests for the static graph run concurrently. Each path has one module instance. Keep optional capabilities behind dynamic imports to reduce startup bytes. The bootstrap is embedded in every model, while the application's static graph is transferred once for each page.

The build rejects missing module references, static import cycles, unsafe artifact paths, path collisions, emitted assets other than the configured stylesheet, and chunks that another plugin edits after the manifest is generated.

### Shared modules

A page loads and evaluates each module of a build once, however many models and views use it. Variables at the top level of a module are therefore shared by every model of that build. This includes models from other notebooks and kernels in the same JupyterLab tab.

Keep state that belongs to one model inside a factory default export, which runs once for each model:

```ts
import type { AnyWidgetBundleAppModule } from "anywidget-bundle";

// Shared by every model on the page.
const numberFormat = new Intl.NumberFormat("en");

export default (() => {
  // Created for each model and shared by its views.
  let renders = 0;

  return {
    render({ el }) {
      renders += 1;
      el.textContent = `Render ${numberFormat.format(renders)} of this model`;
    },
  };
}) satisfies AnyWidgetBundleAppModule<{}>;
```

Pass that state from the factory to other modules as an argument. anywidget creates a separate `model` object for `initialize` and for each `render` call, so a map keyed by `model` cannot connect them.

A subscription or timer started at the top level of a module runs until the page closes, so start it in `initialize` or `render` and release it through their cleanup.

Builds with different source have different ids and separate module instances, so two versions of a widget can run on one page. The page is the browser document that evaluates the widget. JupyterLab and marimo render outputs in one document. A host that isolates outputs in frames loads the modules once for each frame.

Module requests travel through any live model of the build. When a model is disposed or its kernel stops answering, another model repeats the request. A request that loses its last model waits for the next one. Loading fails with a `timeout` error after 30 seconds in which every kernel stays silent.

A request that fails before evaluation can retry. If the application fails to load, every model waiting for it reports the error, and the next model loads the application again. A dynamically imported chunk that fails during evaluation stays failed until the page reloads.

Code that stores an import promise at the top level of a module also stores its rejection for every later model. This includes `React.lazy`. Clear the stored promise when it rejects so that the next render can request the chunk again.

Evaluated modules stay in memory until the page closes because browsers cannot unload them. Running a cell again reuses them.

### Development

The development entry imports the application through Vite. Vite owns dependency loading, styles, and hot updates in this mode. Python supplies the development entry URL.

Both development and production return model cleanup synchronously from the host's initialization hook. Application initialization can await Python custom-message replies. Hot updates abort the superseded generation immediately, await its view and model cleanup, then initialize and render the replacement.

`devEntry` uses a separate absolute URL-path grammar. Its nonempty segments match `[A-Za-z0-9._@-]+` and cannot be `.` or `..`. Queries, fragments, percent escapes, and backslashes are rejected. Set Python's `dev_entry` to the same path when you customize `devEntry`.

### Bundle app contract

The configured module exports an `AnyWidgetBundleApp` object or a zero-argument factory that returns one synchronously or asynchronously. A bundle app provides `initialize`, `render`, or both.

| Export                             | Contract                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------- |
| `AnyWidgetBundleApp<ModelState>`   | Bundle app with an `initialize` hook, a `render` hook, or both.           |
| `AnyWidgetBundleAppModule<State>`  | Bundle app or zero-argument synchronous or asynchronous factory.          |
| `AnyWidgetBundleInitialize<State>` | Model hook that returns cleanup, resolves to cleanup, or returns nothing. |
| `AnyWidgetBundleOptions`           | Options accepted by `anywidgetBundle`.                                    |
| `AnyWidgetBundleOutputOptions`     | Optional entry, app, and stylesheet artifact paths.                       |

The generated frontend module starts loading during anywidget's `initialize` hook and returns model teardown synchronously. After the bundle app resolves, its own `initialize` hook runs and may return a cleanup function or `undefined`.

App types require an explicit model-state type, such as `AnyWidgetBundleApp<{ count: number }>` or `AnyWidgetBundleApp<{}>` for an app with no synchronized values. Model getters and setters retain the declared field types.

`render` waits for module loading and application initialization. It receives the host, model, element, experimental APIs, and lifecycle signal from anywidget. Application code removes its own model listeners through the returned cleanup function or lifecycle signal. Bundle cleanup withdraws the model's pending module requests and removes the custom-message listener. The shared modules stay loaded for other models.

The host must implement the anywidget 0.11 lifecycle signals. Each application phase receives an owned signal composed with the host signal. A failed initializer aborts its generation, and a failed render aborts that view's resources. Loading and initialization failures are reported even for models with no displayed view. Python observes these reports through [`bundle_status`](./python.md#bundle-status).

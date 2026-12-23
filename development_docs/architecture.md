# Architecture

`anywidget-bundle` turns a bundle app into a lean anywidget frontend module and a wheel-packaged JavaScript graph.

```text
bundle app -> Vite -> index.js ---------------------------> anywidget _esm
                   -> anywidget.json -> Bundle allowlist
                   -> chunks/*.js -> Python wheel <-> custom messages <-> page-wide graph
                   -> widget.css --------------------------> anywidget _css
```

## Vite package

The plugin resolves the configured bundle app and builds two roots. `index.js` is a small frontend module embedded in the widget. `chunks/app.js` and its split dependencies form the application graph. Vite combines imported CSS into `widget.css` and inlines other assets.

`anywidget.json` records the build id, bootstrap, stylesheet, app entry, and the path and SHA-256 digest of every JavaScript module that Python may serve. The build validates portable artifact paths, collisions, module references, and static import cycles before it emits the manifest. Split chunks use opaque `chunk-[hash]` names beside the app entry.

The build id is the SHA-256 digest of the bootstrap source and the module digests. The plugin computes it after chunk generation, then replaces two placeholders in the bootstrap with the id and the app's static dependencies. The digest covers the bootstrap before that replacement. Including the bootstrap means that two models share a graph only when both the loader runtime and the application match. Unminified output carries source paths relative to the working directory, so builds from different directories can have different ids. That costs sharing between them and never joins different builds.

During development, the plugin exposes `devEntry` with Vite's client and the app export. Its separate URL-path grammar accepts `[A-Za-z0-9._@-]+` segments. Vite serves dependencies and styles directly. Hot updates replace the app lifecycle while the development entry remains mounted.

## Python package

`Bundle` reads `anywidget.json` for each call, shares the parsed result between equal manifests, and uses its modules as a read allowlist. Every resolved artifact target must remain beneath `static_dir`. `BundledWidget` reads the bootstrap and stylesheet before the anywidget base class initializes its synchronized traits, then registers the bundle custom-message handler.

Each widget keeps the manifest that belongs to its bootstrap. Python verifies a module against that manifest before sending it, because the page shares the source under the build id. When the files on disk hold another build, the request fails with `bundle_replaced`.

A published widget wheel keeps the manifest and bootstrap of the npm release that built it, while installers resolve the Python package separately. Python therefore reads every released manifest version and answers requests in the protocol version they carry. Version 1 has no build id and no digests.

Module requests carry protocol version, request ID, and manifest path. A `null` path is a probe, which Python answers with the metadata alone. A successful response echoes that metadata and sends JavaScript source in one binary buffer. An error response carries a structured code and message with no source buffer. Envelopes for other widget protocols pass through the shared custom-message channel.

The consuming Python project packages the complete generated static directory in its wheel. The generic `anywidget-bundle` Python distribution provides the loader classes, while each widget distribution owns its bootstrap, manifest, chunks, and stylesheet.

## Browser module loading

anywidget owns host composition: it evaluates `_esm`, binds each model once, renders its views, and signals disposal. The bundle owns delivery of the wheel-packaged module graph and the lifecycle of the app inside each binding. A graph belongs to the page and a build id. Models use it and lend it their message channels.

JupyterLab evaluates the bootstrap once for each model, while marimo shares it by content. `registry.ts` therefore keeps graphs on the page's global object, under a versioned symbol and keyed by build id. Rewritten dynamic imports find their graph through the same registry. A host that isolates outputs in frames has one registry for each frame.

| Module                | Owns                                                               |
| --------------------- | ------------------------------------------------------------------ |
| `registry.ts`         | Page-wide map from build id to graph                               |
| `module-loader.ts`    | Source parsing, import rewriting, object URLs, and module identity |
| `module-transport.ts` | Choice of the model that carries a request, failover, and timeouts |
| `protocol.ts`         | Request correlation and decoding on the channel of one model       |
| `runtime.ts`          | Attachment of a model to its graph and recovery from a failed app  |

Static relative dependencies load before their importers. The bootstrap requests the app's static dependencies together with the app, which saves the round trip that parsing the app first would cost. Literal relative dynamic imports re-enter the graph. HTTP imports and computed dynamic imports continue through the browser.

### Transport

A request goes to the attached model that most recently attached or answered. If that model is disposed or reports an error, the next model repeats the request. The load fails after every attached model has reported an error. A request whose models were all disposed waits for the next model, because app code that keeps its import promise outlives them.

A channel can also die without a signal. JupyterLab keeps the models of a restarted kernel and sends no destroy event. After one second without progress, the transport probes the other models. A kernel answers in order, so a probe that returns before the source shows that the first channel is dead or blocked, and the probed model repeats the request. A slow kernel sends the source first and never sends it twice. The load fails with `timeout` after 30 seconds in which no model answers.

### Failure and retry

Failures before evaluation can retry. When the app fails to load or evaluate, every model waiting for it receives the original error, the graph leaves the registry, and its object URLs are revoked. The next model starts over, so a repaired connection does not require a page reload. A failed dynamic import is tried again under the same object URL. The browser returns the original failure for a module that it already evaluated, and repeats a fetch that failed before evaluation.

### Memory

Model cleanup withdraws the model's pending requests, removes its custom-message listener, and detaches it from the transport. The graph, its object URLs, and its evaluated modules stay until the page closes, including after the last model leaves. The browser cannot unload an evaluated module, so dropping the graph would leak one copy each time a cell runs again. Memory is bounded by the number of distinct builds that a page has displayed.

JupyterLab keeps models after a kernel restart or a closed notebook tab until the page reloads. Their readers stay attached for the same time.

When `dev_server_env` selects a Vite server, `Bundle` returns the development entry URL and an empty stylesheet. The browser imports the application through Vite.

## Lifecycle ownership

Module evaluation is shared, and everything after it belongs to one model. A factory default export runs once for each model. Initialization, rendering, cleanup, errors, and `bundle_status` are independent of other models.

The bootstrap starts production module loading during `initialize`. It returns model teardown synchronously so custom-message responses can arrive, then invokes the application `initialize` hook after the app module resolves. Application initialization may return cleanup or `undefined`. Rendering waits for loading and initialization before it invokes the application `render` hook. Application cleanup owns model listeners registered by that lifecycle call, while the bundle removes its protocol listener by callback identity.

This boundary requires anywidget 0.11 and `@anywidget/types` 0.4.

`lifecycle.ts` owns the application lifecycle in production and development. Both entries return synchronously from host initialization. Generation cancellation happens before waiting for hot-update cleanup. Model and view controllers abort application resources on failures, while the original failure remains observable by subsequent render calls.

Version 1 `anywidget-bundle:status` messages carry lifecycle state and structured errors to the Python `bundle_status` trait. Reporting starts before application loading, so the application is not responsible for reporting its own import failure.

The Python package registers an optional Hatch build hook that validates a consumer's complete artifact tree before archive creation. The hook uses the same `Bundle.validate()` contract as widget construction.

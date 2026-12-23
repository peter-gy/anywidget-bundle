import type { AnyModel } from "@anywidget/types";

import type { AnyWidgetBundleAppModule } from "./types";

import { abortError, isAbortError, untilAborted } from "./abort";
import { createModuleLoader, type ModuleLoaderOptions } from "./module-loader";
import { createModuleTransport } from "./module-transport";
import { createModuleReader } from "./protocol";
import { bundleGraphs, type BundleGraph } from "./registry";
import { isAppDefinition } from "./guards";

export type AnyWidgetBundleReference = {
  /** Digest of the bootstrap and every module. Equal ids share one graph. */
  id: string;
  app: string;
  /** Static dependencies of the app, requested together with it. */
  preload: readonly string[];
};

export async function loadAnyWidgetBundleApp<ModelState extends Record<string, unknown>>(
  model: AnyModel<ModelState>,
  bundle: AnyWidgetBundleReference,
  signal: AbortSignal,
  options: ModuleLoaderOptions = {},
): Promise<AnyWidgetBundleAppModule<ModelState>> {
  if (signal.aborted) throw abortError();
  const graph = bundleGraphs().get(bundle.id) ?? createBundleGraph(bundle, options);
  const detach = graph.attach(createModuleReader(model, signal));
  signal.addEventListener("abort", detach, { once: true });
  let module: object;

  try {
    module = await untilAborted(graph.app(), signal);
  } catch (error) {
    detach();

    // The models that carried this load all left as this one attached.
    if (isAbortError(error) && !signal.aborted) {
      return loadAnyWidgetBundleApp(model, bundle, signal, options);
    }

    throw error;
  }

  if (!("default" in module))
    throw new Error("Anywidget bundle app module must have a default export.");
  const app = module.default;

  if (!isAppModule<ModelState>(app)) {
    throw new Error("Anywidget bundle module must export a widget definition.");
  }

  return app;
}

// A graph outlives its models. The browser never unloads evaluated modules, so
// dropping one would leak a copy each time a cell runs again.
function createBundleGraph(
  bundle: AnyWidgetBundleReference,
  options: ModuleLoaderOptions,
): BundleGraph {
  const graphs = bundleGraphs();
  const transport = createModuleTransport();
  const loader = createModuleLoader(bundle.id, transport.read, options);
  let app: Promise<object> | undefined;

  const loadApp = async () => {
    try {
      return await loader.import(bundle.app, bundle.preload);
    } catch (error) {
      // No model uses a graph whose app failed. The next model starts over.
      if (graphs.get(bundle.id) === graph) graphs.delete(bundle.id);
      loader.dispose();
      throw error;
    }
  };

  const graph: BundleGraph = {
    app: () => (app ??= loadApp()),
    attach: transport.attach,
    import: loader.import,
  };

  graphs.set(bundle.id, graph);

  return graph;
}

function isAppModule<ModelState extends Record<string, unknown>>(
  value: unknown,
): value is AnyWidgetBundleAppModule<ModelState> {
  return typeof value === "function" || isAppDefinition<ModelState>(value);
}

export type { AnyWidgetBundleApp, AnyWidgetBundleAppModule } from "./types";

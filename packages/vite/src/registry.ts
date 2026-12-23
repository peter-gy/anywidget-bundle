import type { ModuleLoader } from "./module-loader";
import type { ModuleTransport } from "./module-transport";

export type BundleGraph = {
  /** Resolves with the evaluated app module. */
  app(): Promise<object>;
  attach: ModuleTransport["attach"];
  import: ModuleLoader["import"];
};

// JupyterLab evaluates the bootstrap once per model, so state shared by the
// models of a page lives on the global object. Blob modules also have no
// package-relative route back to their loader and find it here.
const GRAPHS = "anywidget-bundle.graphs.v1";

const GRAPHS_SYMBOL = Symbol.for(GRAPHS);

export function bundleGraphs(): Map<string, BundleGraph> {
  // SAFETY: This versioned symbol is owned by the bundle runtime in this realm.
  // A bundle id covers the bootstrap source, so every entry has this shape.
  const global = globalThis as typeof globalThis & {
    [GRAPHS_SYMBOL]?: Map<string, BundleGraph>;
  };

  return (global[GRAPHS_SYMBOL] ??= new Map());
}

export function bundleGraphExpression(id: string): string {
  return `globalThis[Symbol.for(${JSON.stringify(GRAPHS)})].get(${JSON.stringify(id)})`;
}

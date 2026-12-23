import { init, parse } from "es-module-lexer/minimal";
import type { ImportSpecifier } from "es-module-lexer/minimal";

import { isJavaScriptArtifactPath } from "./artifact-path";
import { bundleGraphExpression } from "./registry";

const STATIC_IMPORT = 1;

const DYNAMIC_IMPORT = 2;

const IMPORT_META = 3;

type ModuleLoaderState = {
  id: string;
  read: (path: string) => Promise<string>;
  modules: Map<string, Promise<object>>;
  sources: Map<string, Promise<ParsedModule>>;
  urls: Map<string, string>;
  disposed: boolean;
  options: ModuleLoaderOptions;
};

type ParsedModule = {
  source: string;
  imports: ReadonlyArray<ImportSpecifier>;
};

type Replacement = {
  start: number;
  end: number;
  value: string;
};

export type ModuleLoaderOptions = {
  createModuleUrl?: (source: string, path: string) => string;
  importModule?: (url: string) => Promise<object>;
  revokeModuleUrl?: (url: string) => void;
};

export type ModuleLoader = {
  /** Loads a module. `preload` names static dependencies to request with it. */
  import: (path: string, preload?: ReadonlyArray<string>) => Promise<object>;
  dispose: () => void;
};

export function createModuleLoader(
  id: string,
  read: (path: string) => Promise<string>,
  options: ModuleLoaderOptions = {},
): ModuleLoader {
  const state: ModuleLoaderState = {
    id,
    read,
    modules: new Map(),
    sources: new Map(),
    urls: new Map(),
    disposed: false,
    options,
  };

  return {
    import: (path, preload = []) => importModule(state, path, preload),
    dispose() {
      state.disposed = true;

      for (const url of state.urls.values()) {
        revokeUrl(state, url);
      }
      state.urls.clear();
      state.sources.clear();
      state.modules.clear();
    },
  };
}

async function importModule(
  state: ModuleLoaderState,
  path: string,
  preload: ReadonlyArray<string>,
): Promise<object> {
  const modulePath = normalizeModulePath(path);
  const existing = state.modules.get(modulePath);

  if (existing) {
    return existing;
  }
  const next = loadModule(state, modulePath, preload);
  state.modules.set(modulePath, next);

  return next;
}

async function loadModule(
  state: ModuleLoaderState,
  path: string,
  preload: ReadonlyArray<string>,
): Promise<object> {
  try {
    const closure = new Map<string, ParsedModule>();
    await Promise.all([
      readClosure(state, path, closure),
      ...preload.map((dependency) => readClosure(state, dependency, closure)),
    ]);
    // Construction is synchronous, so concurrent roots share one URL and one
    // ESM instance for each module path.
    const url = createModuleUrl(state, path, closure, []);

    return await (state.options.importModule ?? importModuleUrl)(url);
  } catch (error) {
    // The browser keeps the evaluation result of this URL and returns the same
    // failure again. An HTTP import that it could not fetch can still recover.
    state.modules.delete(path);
    throw error;
  }
}

/** Reads a module and every static dependency that has no URL yet. */
async function readClosure(
  state: ModuleLoaderState,
  path: string,
  closure: Map<string, ParsedModule>,
): Promise<void> {
  if (state.urls.has(path)) {
    return;
  }
  const parsed = await readParsedModule(state, path);

  if (closure.has(path)) {
    return;
  }
  closure.set(path, parsed);
  await Promise.all(
    parsed.imports.map(async (record) => {
      if (isStaticImport(record) && record.n !== undefined && isRelativeImport(record.n)) {
        await readClosure(state, importPath(path, record), closure);
      }
    }),
  );
}

function createModuleUrl(
  state: ModuleLoaderState,
  path: string,
  closure: ReadonlyMap<string, ParsedModule>,
  ancestors: ReadonlyArray<string>,
): string {
  const existing = state.urls.get(path);

  if (existing) {
    return existing;
  }

  if (ancestors.includes(path)) {
    throw new Error(`Static anywidget bundle import cycle: ${[...ancestors, path].join(" -> ")}`);
  }

  const parsed = closure.get(path);

  if (!parsed || state.disposed) {
    throw new Error(`Could not resolve bundle module ${path}.`);
  }
  // Blob source needs concrete URLs for static dependencies before its own URL
  // can be created. This dependency-first order also makes static cycles invalid.
  const nextAncestors = [...ancestors, path];

  const source = rewriteImports(parsed, path, state.id, (dependency) =>
    createModuleUrl(state, dependency, closure, nextAncestors),
  );

  // Later chunks import this URL by name, so it stays live with the graph.
  const url = createUrl(state, source, path);
  state.urls.set(path, url);
  state.sources.delete(path);

  return url;
}

async function readParsedModule(state: ModuleLoaderState, path: string): Promise<ParsedModule> {
  const existing = state.sources.get(path);

  if (existing) {
    return existing;
  }

  const next = state.read(path).then(async (source) => {
    await init;
    const [imports] = parse(source, path);
    validateImports(path, imports);

    return { source, imports };
  });

  state.sources.set(path, next);

  try {
    return await next;
  } catch (error) {
    if (state.sources.get(path) === next) {
      state.sources.delete(path);
    }
    throw error;
  }
}

function validateImports(path: string, imports: ReadonlyArray<ImportSpecifier>): void {
  for (const record of imports) {
    if (record.t === IMPORT_META) {
      continue;
    }

    if (record.t !== STATIC_IMPORT && record.t !== DYNAMIC_IMPORT) {
      throw new Error(`Unsupported import syntax in anywidget bundle module ${path}.`);
    }

    if (record.t === DYNAMIC_IMPORT && record.n === undefined) {
      continue;
    }

    if (record.n === undefined || (!isRelativeImport(record.n) && !isUrlImport(record.n))) {
      throw new Error(`Unsupported import in anywidget bundle module ${path}.`);
    }

    if (isRelativeImport(record.n)) {
      resolveRelativePath(path, record.n);
    }
  }
}

function rewriteImports(
  parsed: ParsedModule,
  path: string,
  bundleId: string,
  dependencyUrl: (path: string) => string,
): string {
  // Literal relative dynamic imports re-enter this graph. URL and computed
  // dynamic imports remain native browser imports.
  const replacements: Array<Replacement> = [];

  for (const record of parsed.imports) {
    if (record.t === IMPORT_META) {
      continue;
    }

    if (record.n === undefined || !isRelativeImport(record.n)) {
      continue;
    }
    const dependencyPath = importPath(path, record);

    if (isStaticImport(record)) {
      replacements.push({ start: record.s, end: record.e, value: dependencyUrl(dependencyPath) });
    } else {
      replacements.push({
        start: record.ss,
        end: record.se,
        value: `${bundleGraphExpression(bundleId)}.import(${JSON.stringify(dependencyPath)})`,
      });
    }
  }

  return applyReplacements(parsed.source, replacements);
}

function applyReplacements(source: string, replacements: ReadonlyArray<Replacement>): string {
  let result = source;

  // Apply edits right to left so earlier lexer offsets remain valid.
  for (const replacement of [...replacements].sort((left, right) => right.start - left.start)) {
    result = `${result.slice(0, replacement.start)}${replacement.value}${result.slice(replacement.end)}`;
  }

  return result;
}

function importPath(path: string, record: ImportSpecifier): string {
  if (record.n === undefined) {
    throw new Error(`Unsupported import in anywidget bundle module ${path}.`);
  }

  return resolveRelativePath(path, record.n);
}

function isStaticImport(record: ImportSpecifier): boolean {
  return record.t === STATIC_IMPORT;
}

function isRelativeImport(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

function isUrlImport(specifier: string): boolean {
  return specifier.startsWith("https://") || specifier.startsWith("http://");
}

function resolveRelativePath(path: string, specifier: string): string {
  const parts: Array<string> = [];

  for (const part of [...path.split("/").slice(0, -1), ...specifier.split("/")]) {
    if (!part || part === ".") {
      continue;
    }

    if (part === "..") {
      if (parts.length === 0) {
        throw new Error(`Anywidget bundle import escapes the bundle root: ${specifier}`);
      }

      parts.pop();
    } else {
      parts.push(part);
    }
  }

  return normalizeModulePath(parts.join("/"));
}

function normalizeModulePath(path: string): string {
  if (!isJavaScriptArtifactPath(path)) {
    throw new Error(`Unsupported anywidget bundle module path: ${path}`);
  }

  return path;
}

function createUrl(state: ModuleLoaderState, source: string, path: string): string {
  return state.options.createModuleUrl
    ? state.options.createModuleUrl(source, path)
    : URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
}

function revokeUrl(state: ModuleLoaderState, url: string): void {
  if (state.options.revokeModuleUrl) {
    state.options.revokeModuleUrl(url);
  } else {
    URL.revokeObjectURL(url);
  }
}

function importModuleUrl(url: string): Promise<object> {
  return import(/* @vite-ignore */ url);
}

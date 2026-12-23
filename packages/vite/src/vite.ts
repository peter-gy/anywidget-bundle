import { isString } from "./guards";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import { normalizePath } from "vite";
import type { Plugin, UserConfig } from "vite";

import {
  artifactPathsConflict,
  isJavaScriptArtifactPath,
  isStylesheetArtifactPath,
  javascriptExtension,
} from "./artifact-path";

export type AnyWidgetBundleOutputOptions = {
  entry?: string;
  app?: string;
  style?: string;
};

export type AnyWidgetBundleOptions = {
  app: string;
  outDir: string;
  devEntry?: string;
  output?: AnyWidgetBundleOutputOptions;
};

type BundleManifest = {
  version: 2;
  id: string;
  entry: string;
  style: string | null;
  app: string;
  modules: Record<string, string>;
};

type BundleOptions = {
  app: string;
  outDir: string;
  devEntry: string;
  output: Required<AnyWidgetBundleOutputOptions>;
  chunkFileNames: string;
};

type ChunkInfo = {
  type: "chunk";
  fileName: string;
  code: string;
  imports: Array<string>;
  dynamicImports: Array<string>;
};

type AssetInfo = {
  type: "asset";
  fileName: string;
};

const DEV_RUNTIME_ID = "virtual:anywidget-bundle/dev-runtime";

const ENTRY_NAME = "index";

const APP_ENTRY_NAME = "app";

const MANIFEST_FILE = "anywidget.json";

const DEFAULT_DEV_ENTRY = "/@anywidget-bundle/entry";

const ID_PLACEHOLDER = "ANYWIDGET_BUNDLE_ID_PLACEHOLDER";

const PRELOAD_PLACEHOLDER = "ANYWIDGET_BUNDLE_PRELOAD_PLACEHOLDER";

const BUILD_APP_ID = "virtual:anywidget-bundle/app";

const VITE_ID_PREFIX = "/@id/";

const VITE_NULL_BYTE = "__x00__";

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:\//;

const DEV_ENTRY_SEGMENT = /^[A-Za-z0-9._@-]+$/;

const DEFAULT_OUTPUT = {
  entry: "index.js",
  app: "chunks/app.js",
  style: "widget.css",
} as const;

export default function anywidgetBundle(rawOptions: AnyWidgetBundleOptions): Plugin {
  const options = resolveOptions(rawOptions);

  return bundlePlugin(options);
}

function bundlePlugin(options: BundleOptions): Plugin {
  let command: "build" | "serve" = "build";
  let root = process.cwd();
  let buildAppId = options.app;
  const resolvedDevEntryId = `\0virtual:anywidget-bundle/dev-entry:${options.devEntry}`;
  // Generated source imports a browser-form ID. Keep the resolver's original
  // ID so virtual and out-of-root apps re-enter Vite through the same module.
  const developmentAppIds = new Map<string, string>();
  let finalDigests = new Map<string, string>();

  return {
    name: "anywidget-bundle",
    config(_config, env) {
      command = env.command;

      return bundleConfig(options, env.command);
    },
    configResolved(config) {
      // Other config hooks can replace the plugin's build.outDir. Validate the
      // final Vite value before emptyOutDir can remove existing files.
      validateOutDir(config.root, config.build.outDir);

      if (
        command === "build" &&
        config.publicDir &&
        existsSync(config.publicDir) &&
        readdirSync(config.publicDir).length
      ) {
        throw new Error(
          "Anywidget bundle builds cannot use a public directory. Move assets beside the application and import them with relative paths, or set publicDir: false when those files belong to another application.",
        );
      }

      root = config.root;
    },
    async buildStart() {
      if (command !== "build") {
        return;
      }
      buildAppId = await resolveAppImport(this, options.app);
      validateResolvedAppImport(buildAppId);
    },
    resolveId(id) {
      if (id === DEV_RUNTIME_ID) {
        return runtimeSourcePath("dev");
      }

      if (id === BUILD_APP_ID) {
        return buildAppId;
      }

      if (isDevelopmentEntryRequest(id, options.devEntry)) {
        return resolvedDevEntryId;
      }
      const appId = developmentAppIds.get(id);

      if (appId) {
        return appId;
      }

      return null;
    },
    async load(id) {
      if (id === runtimeSourcePath("app-entry")) {
        // Keep package, alias, and virtual app IDs in Vite's normal import
        // pipeline while exposing a stable library entry name.
        return `export { default } from ${JSON.stringify(BUILD_APP_ID)};`;
      }

      if (id === resolvedDevEntryId) {
        const app = await resolveAppImport(this, options.app);
        validateResolvedAppImport(app);
        const browserApp = browserImport(app, root);
        developmentAppIds.clear();
        developmentAppIds.set(browserApp, app);

        return developmentEntrySource(browserApp);
      }

      return null;
    },
    // Run late so the manifest reflects the generated chunk graph. Python
    // treats its module list as the runtime read allowlist.
    generateBundle: {
      order: "post",
      handler(_output, bundle) {
        if (command !== "build") {
          return;
        }
        const fail = (message: string): never => this.error(message);

        const chunks = Object.values(bundle).filter(
          (item): item is typeof item & ChunkInfo => item.type === "chunk",
        );

        const entry = chunks.find((chunk) => chunk.fileName === options.output.entry);
        const app = chunks.find((chunk) => chunk.fileName === options.output.app);

        if (!entry) {
          this.error(`Missing generated anywidget entry ${options.output.entry}.`);
        }

        if (!app) {
          this.error(`Missing generated anywidget app ${options.output.app}.`);
        }

        // anywidget evaluates entry from _esm. App and other chunks are fetched
        // through Python, so entry must remain self-contained.
        if (entry.imports.length || entry.dynamicImports.length) {
          this.error("The generated anywidget entry must be self-contained.");
        }

        const modules = chunks
          .filter((chunk) => chunk.fileName !== options.output.entry)
          .map((chunk) => chunk.fileName)
          .sort((left, right) =>
            left === options.output.app
              ? -1
              : right === options.output.app
                ? 1
                : left < right
                  ? -1
                  : 1,
          );

        validateModuleFiles(fail, modules, options.output.app);
        validateChunkReferences(fail, chunks, new Set(modules));
        const preload = appDependencies(fail, chunks, modules, options.output.app);

        const assets = Object.values(bundle).filter(
          (item): item is typeof item & AssetInfo => item.type === "asset",
        );

        const style = validateAssets(fail, assets, options.output.style);

        const artifacts = [
          MANIFEST_FILE,
          options.output.entry,
          ...modules,
          ...(style ? [style] : []),
        ];

        if (artifactPathsConflict(artifacts)) {
          this.error("Generated anywidget bundle artifact paths must not collide.");
        }

        const digests = Object.fromEntries(
          modules.map((path) => {
            const chunk = chunks.find((candidate) => candidate.fileName === path);

            return [path, sha256(chunk?.code ?? "")] as const;
          }),
        );

        // The id covers everything the page evaluates, including the bootstrap,
        // so models share a graph only when loader and application both match.
        const id = sha256(JSON.stringify([entry.code, digests]));
        entry.code = embed(fail, entry.code, ID_PLACEHOLDER, id);
        entry.code = embed(fail, entry.code, PRELOAD_PLACEHOLDER, preload.join(","));

        finalDigests = new Map([...Object.entries(digests), [entry.fileName, sha256(entry.code)]]);

        const manifest: BundleManifest = {
          version: 2,
          id,
          entry: options.output.entry,
          style,
          app: options.output.app,
          modules: digests,
        };

        this.emitFile({
          type: "asset",
          fileName: MANIFEST_FILE,
          source: `${JSON.stringify(manifest, null, 2)}\n`,
        });
      },
    },
    // Another plugin can still edit a chunk after the manifest describes it.
    writeBundle(_output, bundle) {
      for (const [path, digest] of finalDigests) {
        const chunk = bundle[path];

        if (chunk?.type !== "chunk" || sha256(chunk.code) !== digest) {
          this.error(
            `Bundle module ${path} changed after ${MANIFEST_FILE} was generated. Edit chunks in renderChunk, or in a generateBundle hook that runs before anywidgetBundle.`,
          );
        }
      }
    },
  };
}

function bundleConfig(options: BundleOptions, command: "build" | "serve"): UserConfig {
  return {
    define: {
      "process.env.NODE_ENV": JSON.stringify(command === "serve" ? "development" : "production"),
      __ANYWIDGET_BUNDLE_APP_MODULE__: JSON.stringify(options.output.app),
      __ANYWIDGET_BUNDLE_ID__: JSON.stringify(ID_PLACEHOLDER),
      __ANYWIDGET_BUNDLE_PRELOAD__: JSON.stringify(PRELOAD_PLACEHOLDER),
    },
    build: {
      outDir: options.outDir,
      emptyOutDir: true,
      target: "esnext",
      lib: {
        // Build the bootstrap and app as separate roots. The bootstrap loads the
        // Python-served app graph through the module protocol.
        entry: {
          [ENTRY_NAME]: runtimeSourcePath("build"),
          [APP_ENTRY_NAME]: runtimeSourcePath("app-entry"),
        },
        cssFileName: "widget",
        formats: ["es"],
      },
      copyPublicDir: false,
      // The module protocol serves JavaScript. Inline other assets and collapse
      // CSS into the single stylesheet exposed through anywidget.
      cssCodeSplit: false,
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      rollupOptions: {
        output: {
          entryFileNames: (chunk) =>
            chunk.name === ENTRY_NAME ? options.output.entry : options.output.app,
          chunkFileNames: options.chunkFileNames,
          assetFileNames: (asset) =>
            (asset.names?.[0] ?? asset.name ?? "").endsWith(".css")
              ? options.output.style
              : "assets/[name]-[hash][extname]",
        },
      },
    },
  };
}

function developmentEntrySource(app: string): string {
  return `
		import { createAnyWidgetBundleDevelopmentEntry } from ${JSON.stringify(DEV_RUNTIME_ID)};
		import app from ${JSON.stringify(app)};
		const entry = createAnyWidgetBundleDevelopmentEntry(app);
		if (import.meta.hot) {
			const hot = import.meta.hot;
			const invalidate = (error) => {
				console.error("Anywidget bundle hot update failed.", error);
				hot.invalidate("Anywidget bundle hot update failed.");
			};
			import.meta.hot.accept(${JSON.stringify(app)}, (module) => {
				if (!module || !("default" in module)) {
					invalidate(new Error("Anywidget bundle app must have a default export."));
					return;
				}
				void entry.update(module.default).catch(invalidate);
			});
			import.meta.hot.dispose(() =>
				entry.dispose().catch((error) => {
					console.error("Anywidget bundle hot disposal failed.", error);
				}),
			);
		}
		export default entry.widget;
	`;
}

function validateModuleFiles(
  error: (message: string) => never,
  modules: ReadonlyArray<string>,
  app: string,
): void {
  if (!modules.includes(app)) {
    error(`Bundle modules must include ${app}.`);
  }

  for (const path of modules) {
    if (!isJavaScriptArtifactPath(path)) {
      error(`Unsupported anywidget bundle module path ${path}.`);
    }
  }
}

function validateChunkReferences(
  error: (message: string) => never,
  chunks: ReadonlyArray<ChunkInfo>,
  modules: ReadonlySet<string>,
): void {
  for (const chunk of chunks) {
    if (!modules.has(chunk.fileName)) {
      continue;
    }

    for (const dependency of [...chunk.imports, ...chunk.dynamicImports]) {
      if (!modules.has(dependency) && !isUrlImport(dependency)) {
        error(`Bundle module ${chunk.fileName} references unsupported module ${dependency}.`);
      }
    }
  }
}

function isUrlImport(specifier: string): boolean {
  return specifier.startsWith("https://") || specifier.startsWith("http://");
}

/** Returns the app's transitive static dependencies and rejects static cycles. */
function appDependencies(
  error: (message: string) => never,
  chunks: ReadonlyArray<ChunkInfo>,
  modules: ReadonlyArray<string>,
  app: string,
): Array<string> {
  // The browser creates Blob URLs dependency-first. A static cycle has no first
  // URL that can be embedded, so reject it while the bundler exposes the graph.
  const graph = new Map(
    chunks.flatMap((chunk) =>
      modules.includes(chunk.fileName)
        ? [[chunk.fileName, chunk.imports.filter((path) => modules.includes(path))] as const]
        : [],
    ),
  );

  const visited = new Set<string>();
  const active = new Set<string>();

  const visit = (path: string) => {
    if (active.has(path)) {
      error(`Static anywidget bundle import cycle includes ${path}.`);
    }

    if (visited.has(path)) {
      return;
    }
    active.add(path);

    for (const dependency of graph.get(path) ?? []) {
      visit(dependency);
    }
    active.delete(path);
    visited.add(path);
  };

  visit(app);
  const dependencies = [...visited].filter((path) => path !== app);

  for (const path of graph.keys()) {
    visit(path);
  }

  return dependencies;
}

function sha256(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

function embed(
  error: (message: string) => never,
  source: string,
  placeholder: string,
  value: string,
): string {
  if (!source.includes(placeholder)) {
    error(`The generated anywidget entry must contain ${placeholder}.`);
  }

  // Values hold only digest and artifact path characters, which every
  // JavaScript string delimiter accepts without escapes.
  return source.replaceAll(placeholder, value);
}

function validateAssets(
  error: (message: string) => never,
  assets: ReadonlyArray<AssetInfo>,
  styleFile: string,
): string | null {
  let style: string | null = null;

  for (const asset of assets) {
    if (asset.fileName !== styleFile) {
      error(`Unsupported emitted anywidget bundle asset ${asset.fileName}.`);
    }

    if (style) {
      error(`The anywidget bundle emitted more than one ${styleFile}.`);
    }
    style = styleFile;
  }

  return style;
}

function resolveOptions(options: AnyWidgetBundleOptions): BundleOptions {
  if (!isPlainObject(options)) {
    throw new Error("anywidgetBundle options must be an object.");
  }

  for (const key of Object.keys(options)) {
    if (key !== "app" && key !== "outDir" && key !== "devEntry" && key !== "output") {
      throw new Error(`anywidgetBundle ${key} is not supported.`);
    }
  }

  if (!isString(options.app) || options.app.length === 0) {
    throw new Error("anywidgetBundle app must be a non-empty Vite module ID.");
  }

  if (!isString(options.outDir) || options.outDir.length === 0) {
    throw new Error("anywidgetBundle outDir must be a non-empty directory path.");
  }

  const devEntry = options.devEntry === undefined ? DEFAULT_DEV_ENTRY : options.devEntry;
  validateDevEntry(devEntry);
  const outputOptions = options.output;

  if (outputOptions !== undefined && !isPlainObject(outputOptions)) {
    throw new Error("anywidgetBundle output must be an object.");
  }

  if (outputOptions) {
    for (const key of Object.keys(outputOptions)) {
      if (key !== "entry" && key !== "app" && key !== "style") {
        throw new Error(`anywidgetBundle output.${key} is not supported.`);
      }
    }
  }

  const output = {
    entry: validateOutputPath(
      "output.entry",
      outputOptions?.entry === undefined ? DEFAULT_OUTPUT.entry : outputOptions.entry,
      isJavaScriptArtifactPath,
    ),
    app: validateOutputPath(
      "output.app",
      outputOptions?.app === undefined ? DEFAULT_OUTPUT.app : outputOptions.app,
      isJavaScriptArtifactPath,
    ),
    style: validateOutputPath(
      "output.style",
      outputOptions?.style === undefined ? DEFAULT_OUTPUT.style : outputOptions.style,
      isStylesheetArtifactPath,
    ),
  };

  if (artifactPathsConflict([MANIFEST_FILE, output.entry, output.app, output.style])) {
    throw new Error("anywidgetBundle output paths must not collide.");
  }

  // Keep split chunks beside the app entry and reuse its extension. The runtime
  // resolves emitted relative specifiers against these manifest paths.
  const slash = output.app.lastIndexOf("/");
  const directory = slash === -1 ? "" : output.app.slice(0, slash + 1);

  return {
    app: options.app,
    outDir: options.outDir,
    devEntry,
    output,
    chunkFileNames: `${directory}chunk-[hash]${javascriptExtension(output.app)}`,
  };
}

function validateDevEntry(value: string): void {
  if (
    !isString(value) ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.length === 1 ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("%") ||
    value.includes("\\") ||
    value
      .slice(1)
      .split("/")
      .some((part) => !DEV_ENTRY_SEGMENT.test(part) || part === "." || part === "..")
  ) {
    throw new Error(
      "anywidgetBundle devEntry must be an absolute Vite path without a query or fragment.",
    );
  }
}

function validateOutDir(root: string, outDir: string): void {
  const canonicalRoot = canonicalPath(root);
  const canonicalOutDir = canonicalPath(resolve(root, outDir));
  const rootFromOutDir = relative(canonicalOutDir, canonicalRoot);

  if (
    rootFromOutDir === "" ||
    (rootFromOutDir !== ".." &&
      !rootFromOutDir.startsWith(`..${posix.sep}`) &&
      !rootFromOutDir.startsWith(`..${win32.sep}`) &&
      !isAbsolute(rootFromOutDir))
  ) {
    throw new Error("anywidgetBundle outDir must not be the Vite root or one of its ancestors.");
  }
}

function canonicalPath(path: string): string {
  const missing: Array<string> = [];
  let existing = resolve(path);

  while (!existsSync(existing)) {
    const parent = dirname(existing);

    if (parent === existing) {
      return resolve(path);
    }
    missing.unshift(basename(existing));
    existing = parent;
  }

  return resolve(realpathSync.native(existing), ...missing);
}

function validateOutputPath(
  label: string,
  value: string,
  accepts: (value: string) => boolean,
): string {
  if (!isString(value) || !accepts(value)) {
    throw new Error(`anywidgetBundle ${label} must be a safe relative bundle path.`);
  }

  return value;
}

function isPlainObject<Value>(value: Value): value is Value & object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

async function resolveAppImport(
  context: { resolve: PluginContextResolve },
  app: string,
): Promise<string> {
  const direct = await context.resolve(app, undefined, { skipSelf: true });

  if (direct) {
    return direct.id;
  }

  return app;
}

function validateResolvedAppImport(id: string): void {
  // Vite also uses query and fragment suffixes in resolved IDs. A successful
  // lookup means the delimiter belongs to the filename. The browser would parse
  // it as URL metadata.
  if (isAbsoluteFilePath(id) && (id.includes("?") || id.includes("#")) && existsSync(id)) {
    throw new Error(
      "anywidgetBundle app filesystem paths must not contain ? or # filename characters.",
    );
  }
}

type PluginContextResolve = (
  source: string,
  importer?: string,
  options?: { skipSelf?: boolean },
) => Promise<{ id: string } | null>;

function browserImport(id: string, root: string): string {
  // Resolved filesystem and virtual IDs must be rendered as Vite browser
  // request forms before they are embedded in the development entry.
  const normalized = normalizePath(id);

  if (normalized.startsWith("\0")) {
    return `${VITE_ID_PREFIX}${normalized.replace("\0", VITE_NULL_BYTE)}`;
  }

  if (normalized.startsWith("/@fs/") || normalized.startsWith(VITE_ID_PREFIX)) {
    return normalized;
  }

  if (isAbsoluteFilePath(normalized)) {
    const relativePath = relativeToRoot(normalizePath(root), normalized);

    if (relativePath !== undefined) {
      return `/${relativePath}`;
    }

    return `/@fs/${normalized.replace(/^\/+/, "")}`;
  }

  if (normalized.startsWith("/") || normalized.includes(":")) {
    return normalized;
  }

  return `/${normalized}`;
}

function isAbsoluteFilePath(path: string): boolean {
  return posix.isAbsolute(path) || win32.isAbsolute(path);
}

function relativeToRoot(root: string, id: string): string | undefined {
  const path = WINDOWS_DRIVE_PATH.test(root) || WINDOWS_DRIVE_PATH.test(id) ? win32 : posix;

  if (!path.isAbsolute(root) || !path.isAbsolute(id)) {
    return undefined;
  }
  const relativePath = normalizePath(path.relative(root, id));

  if (path.isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith("../")) {
    return undefined;
  }

  return relativePath;
}

function isDevelopmentEntryRequest(id: string, devEntry: string): boolean {
  return id === devEntry || id === `${devEntry}?anywidget`;
}

function runtimeSourcePath(module: "app-entry" | "build" | "dev"): string {
  // Direct TypeScript execution and the published JavaScript plugin resolve
  // different sibling extensions.
  const extension = import.meta.filename.endsWith(".ts") ? ".ts" : ".js";

  return normalizePath(join(import.meta.dirname, `${module}${extension}`));
}

import { isCallable, isString, isObject } from "../src/guards";
import type { AnyModel, Experimental, Host, Initialize, Render } from "@anywidget/types";
import { init, parse } from "es-module-lexer/minimal";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { build, createServer, normalizePath } from "vite";
import type { Plugin, ViteDevServer } from "vite";
import anywidgetBundle from "../src/index";
import type { AnyWidgetBundleOptions } from "../src/index";

type BuiltWidgetDefinition = { initialize: Initialize; render: Render };

type BuiltWidgetModule = { default: () => BuiltWidgetDefinition | Promise<BuiltWidgetDefinition> };

type Manifest = {
  version: number;
  id: string;
  entry: string;
  style: string | null;
  app: string;
  modules: Record<string, string>;
};

const temporaryDirectories: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("anywidgetBundle", () => {
  test.each(["javascript", "css"])(
    "rejects public assets referenced from %s before packaging",
    async (kind) => {
      const fixture = await createFixture({
        "app.ts":
          kind === "javascript"
            ? 'import icon from "/icon.svg"; export default { render({el}) {el.textContent = icon;} };'
            : 'import "./style.css"; export default {render() {}};',
        "style.css": '.widget { background: url("/icon.svg"); }',
        "public/icon.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });

      await expect(buildFixture(fixture)).rejects.toThrow("cannot use a public directory");
    },
  );
  test("builds a manifest-backed module graph and optional CSS", async () => {
    const fixture = await createFixture({
      "app.ts": `
        import "./style.css";
        export default async () => ({
          initialize: async () => undefined,
          render: async ({ el }) => {
            const lazy = await import("./lazy.ts");
            el.textContent = lazy.label;
          },
        });
      `,
      "lazy.ts": `export const label = "ready";`,
      "style.css": `.widget { background-image: url("./pixel.svg"); }`,
      "pixel.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`,
    });

    await buildFixture(fixture, {
      output: {
        entry: "esm/widget.mjs",
        app: "modules/main.mjs",
        style: "styles/widget.css",
      },
    });
    const manifest = await readManifest(fixture.outDir);

    expect(manifest).toMatchObject({
      version: 2,
      entry: "esm/widget.mjs",
      style: "styles/widget.css",
      app: "modules/main.mjs",
    });
    const modules = Object.keys(manifest.modules);
    expect(modules[0]).toBe(manifest.app);
    expect(modules.length).toBeGreaterThan(1);
    expect(modules.slice(1)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^modules\/chunk-[A-Za-z0-9_-]+\.mjs$/)]),
    );
    expect(modules.slice(1).every((path) => !path.includes("lazy"))).toBe(true);
    await Promise.all(
      Object.entries(manifest.modules).map(async ([path, digest]) => {
        const source = await readFile(join(fixture.outDir, path));
        expect(createHash("sha256").update(source).digest("hex")).toBe(digest);
      }),
    );

    const entry = await readFile(join(fixture.outDir, manifest.entry), "utf8");
    await init;
    expect(parse(entry, manifest.entry)[0].filter((record) => record.n !== undefined)).toEqual([]);
    expect(entry).toContain("anywidget-bundle:request");
    expect(entry).toContain(manifest.id);
    const css = await readFile(join(fixture.outDir, manifest.style ?? "missing"), "utf8");
    expect(css).toContain("data:image/svg+xml");

    const requests: Array<{ path?: unknown }> = [];
    const controller = new AbortController();
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(entry).toString("base64")}#${Date.now()}`;

    const built: BuiltWidgetModule = await import(/* @vite-ignore */ moduleUrl);

    const definition = await built.default();

    const cleanup = definition.initialize?.({
      experimental: createExperimental(),
      model: createModel((content) => requests.push(content)),
      signal: controller.signal,
    });

    expect(cleanup).toEqual(expect.any(Function));
    await expect.poll(() => requests.find((request) => request.path)?.path).toBe(manifest.app);
    controller.abort();

    if (isCallable(cleanup)) {
      await cleanup();
    }
  });

  test("derives a repeatable bundle id that covers lazy modules", async () => {
    const fixture = await createFixture({
      "app.ts": `export default { render: async () => import("./lazy.ts") };`,
      "lazy.ts": `export const label = "first";`,
    });

    await buildFixture(fixture);
    const first = await readManifest(fixture.outDir);
    await buildFixture(fixture);
    expect(await readManifest(fixture.outDir)).toEqual(first);

    await writeFile(join(fixture.root, "lazy.ts"), `export const label = "second";`, "utf8");
    await buildFixture(fixture);
    expect((await readManifest(fixture.outDir)).id).not.toBe(first.id);
  });

  test.each([false, true])(
    "requests the app and its static dependencies at once with minify %s",
    async (minify) => {
      const fixture = await createFixture({
        "app.ts": `
          import { shared } from "./shared.ts";
          export default { render: async () => [shared, await import("./lazy.ts")] };
        `,
        "lazy.ts": `export { shared } from "./shared.ts";`,
        "shared.ts": `export const shared = { value: 42 };`,
      });

      await build({
        build: { rolldownOptions: { output: { minify } } },
        configFile: false,
        logLevel: "silent",
        plugins: [anywidgetBundle({ app: fixture.app, outDir: fixture.outDir })],
        root: fixture.root,
      });
      const manifest = await readManifest(fixture.outDir);
      const entry = await readFile(join(fixture.outDir, manifest.entry), "utf8");
      const requests: Array<{ path?: unknown }> = [];
      const controller = new AbortController();

      const built: BuiltWidgetModule = await import(
        /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(entry).toString("base64")}`
      );

      const definition = await built.default();

      await definition.initialize({
        experimental: createExperimental(),
        model: createModel((content) => requests.push(content)),
        signal: controller.signal,
      });

      // Nothing answers, so these requests all precede the first round trip.
      await expect.poll(() => requests.filter((request) => request.path).length).toBe(2);
      const paths = requests.flatMap((request) => (isString(request.path) ? [request.path] : []));
      const shared = paths.find((path) => path !== manifest.app);
      expect(paths).toContain(manifest.app);
      expect(await readFile(join(fixture.outDir, shared ?? "missing"), "utf8")).toContain("42");
      controller.abort();
    },
  );

  test.each(["chunks/app.js", "index.js"])(
    "rejects a plugin that edits %s after the manifest describes it",
    async (path) => {
      const fixture = await createFixture({ "app.ts": `export default { render() {} };` });

      await expect(
        build({
          configFile: false,
          logLevel: "silent",
          plugins: [
            anywidgetBundle({ app: fixture.app, outDir: fixture.outDir }),
            {
              name: "late-banner",
              generateBundle: {
                order: "post",
                handler(_options, bundle) {
                  const chunk = bundle[path];

                  if (chunk?.type === "chunk") {
                    chunk.code = `/* late */ ${chunk.code}`;
                  }
                },
              },
            },
          ],
          root: fixture.root,
        }),
      ).rejects.toThrow(`Bundle module ${path} changed after anywidget.json was generated`);
    },
  );

  test("records a CSS-free bundle explicitly", async () => {
    const fixture = await createFixture({
      "app.ts": `export default { render() {} };`,
    });

    await buildFixture(fixture);

    expect(await readManifest(fixture.outDir)).toMatchObject({
      entry: "index.js",
      app: "chunks/app.js",
      style: null,
      modules: { "chunks/app.js": expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
  });

  test("removes stale CSS when Vite leaves the output directory intact", async () => {
    const fixture = await createFixture({
      "app.ts": `
        import "./style.css";
        export default { render: async () => import("./lazy.ts") };
      `,
      "lazy.ts": `export const value = 42;`,
      "style.css": `.widget { color: red; }`,
    });

    const config = {
      build: { emptyOutDir: false },
      configFile: false as const,
      logLevel: "silent" as const,
      plugins: [anywidgetBundle({ app: fixture.app, outDir: fixture.outDir })],
      root: fixture.root,
    };

    await build(config);
    const firstManifest = await readManifest(fixture.outDir);
    expect(firstManifest.style).toBe("widget.css");
    const modules = Object.keys(firstManifest.modules);
    const staleChunk = modules.find((path) => path !== firstManifest.app);

    if (!staleChunk) {
      throw new Error("Expected a split chunk in the first build.");
    }
    expect((await stat(join(fixture.outDir, "widget.css"))).isFile()).toBe(true);
    expect((await stat(join(fixture.outDir, staleChunk))).isFile()).toBe(true);

    await writeFile(fixture.app, `export default { render() {} };`, "utf8");
    await build(config);

    expect(await readManifest(fixture.outDir)).toMatchObject({
      style: null,
      modules: { "chunks/app.js": expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    await expect(stat(join(fixture.outDir, "widget.css"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(fixture.outDir, staleChunk))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("builds a virtual app module", async () => {
    const fixture = await createFixture({});
    const app = "virtual:fixture-app";

    await build({
      configFile: false,
      logLevel: "silent",
      plugins: [
        {
          name: "fixture-app",
          resolveId(id) {
            if (id === app) {
              return `\0${app}`;
            }
          },
          load(id) {
            if (id === `\0${app}`) {
              return `export default { render() {} };`;
            }
          },
        },
        anywidgetBundle({ app, outDir: fixture.outDir }),
      ],
      root: fixture.root,
    });

    expect(Object.keys((await readManifest(fixture.outDir)).modules)).toEqual(["chunks/app.js"]);
  });

  test("rejects emitted files outside the JavaScript graph and widget stylesheet", async () => {
    const fixture = await createFixture({
      "app.ts": `export default { render() {} };`,
    });

    await expect(
      build({
        configFile: false,
        logLevel: "silent",
        plugins: [
          anywidgetBundle({ app: fixture.app, outDir: fixture.outDir }),
          {
            name: "fixture-extra-asset",
            generateBundle() {
              this.emitFile({ type: "asset", fileName: "extra.txt", source: "extra" });
            },
          },
        ],
        root: fixture.root,
      }),
    ).rejects.toThrow("Unsupported emitted anywidget bundle asset extra.txt");
  });

  test("rejects an output directory that could erase the Vite root", async () => {
    const fixture = await createFixture({
      "app.ts": `export default { render() {} };`,
      "marker.txt": "keep",
    });

    await expect(
      build({
        configFile: false,
        logLevel: "silent",
        plugins: [anywidgetBundle({ app: fixture.app, outDir: fixture.root })],
        root: fixture.root,
      }),
    ).rejects.toThrow("outDir must not be the Vite root");
    expect(await readFile(join(fixture.root, "marker.txt"), "utf8")).toBe("keep");
  });

  test("rejects a resolved output directory that could erase the Vite root", async () => {
    const fixture = await createFixture({
      "app.ts": `export default { render() {} };`,
      "marker.txt": "keep",
    });

    await expect(
      build({
        configFile: false,
        logLevel: "silent",
        plugins: [
          anywidgetBundle({ app: fixture.app, outDir: fixture.outDir }),
          {
            name: "fixture-override-output",
            config() {
              return { build: { outDir: fixture.root } };
            },
          },
        ],
        root: fixture.root,
      }),
    ).rejects.toThrow("outDir must not be the Vite root");
    expect(await readFile(join(fixture.root, "marker.txt"), "utf8")).toBe("keep");
  });

  test("executes the configured app through the development entry", async () => {
    const fixture = await createFixture({
      "app.ts": `export default {
        initialize() { return () => undefined; },
        render({ el }) { el.textContent = "development"; return () => undefined; },
      };`,
    });

    const devEntry = "/@weather-widget/entry";

    const server = await createServer({
      configFile: false,
      logLevel: "silent",
      plugins: [anywidgetBundle({ app: fixture.app, outDir: fixture.outDir, devEntry })],
      root: fixture.root,
      server: { middlewareMode: true },
    });

    const modelController = new AbortController();
    const viewController = new AbortController();
    let disposeModel: (() => void | Promise<void>) | undefined;
    let disposeView: (() => void | Promise<void>) | undefined;

    try {
      const transformed = await server.transformRequest(`${devEntry}?anywidget`);
      expect(transformed?.code).toContain("/app.ts");
      expect(transformed?.code).toContain("default");
      expect(transformed?.code).toContain("/@vite/client");
      expect(transformed?.code).toContain("import.meta.hot.accept");
      expect(transformed?.code).toContain("entry.update");
      expect(transformed?.code).toContain("entry.dispose");

      const loaded = await server.ssrLoadModule(`${devEntry}?anywidget`);

      if (!isBuiltWidgetModule(loaded)) {
        throw new Error("Expected a generated widget module");
      }

      const definition = await loaded.default();
      const model = createModel(() => {});
      const experimental = createExperimental();

      const initialized = await definition.initialize({
        model,
        signal: modelController.signal,
        experimental,
      });

      if (isCallable(initialized)) {
        disposeModel = initialized;
      }

      const el = document.createElement("div");

      const rendered = await definition.render({
        model,
        el,
        signal: viewController.signal,
        experimental,
        host: createHost(),
      });

      if (isCallable(rendered)) {
        disposeView = rendered;
      }

      expect(el.textContent).toBe("development");
    } finally {
      try {
        try {
          await disposeView?.();
        } finally {
          await disposeModel?.();
        }
      } finally {
        viewController.abort();
        modelController.abort();
        await server.close();
      }
    }
  });

  test("serves an app resolved to a Vite virtual module", async () => {
    const fixture = await createFixture({});
    const devEntry = "/@virtual-widget/entry";
    const appSpecifier = "virtual:fixture-app";
    const appId = "\0virtual:fixture-app";
    const browserAppId = "/@id/__x00__virtual:fixture-app";

    const server = await createServer({
      configFile: false,
      root: fixture.root,
      plugins: [
        fixtureAppPlugin(appSpecifier, appId),
        anywidgetBundle({ app: appSpecifier, outDir: fixture.outDir, devEntry }),
      ],
      server: { middlewareMode: true },
    });

    try {
      expect(await developmentImportSpecifiers(server, devEntry)).toContain(browserAppId);
      const acceptedApp = await acceptedDevelopmentApp(server, devEntry);
      expect(acceptedApp.id).toBe(appId);
    } finally {
      await server.close();
    }
  });

  test("serves an app file outside the Vite root through /@fs/", async () => {
    const fixture = await createFixture({});
    const appRoot = await mkdtemp(join(tmpdir(), "anywidget-bundle-app-"));
    temporaryDirectories.push(appRoot);
    const app = join(appRoot, "app.ts");
    await writeFile(app, `export default { render() {} };`, "utf8");
    const devEntry = "/@outside-widget/entry";

    const server = await createServer({
      configFile: false,
      root: fixture.root,
      plugins: [anywidgetBundle({ app, outDir: fixture.outDir, devEntry })],
      server: {
        middlewareMode: true,
        fs: { allow: [fixture.root, appRoot] },
      },
    });

    try {
      const resolvedApp = await server.pluginContainer.resolveId(app);

      if (!resolvedApp) {
        throw new Error(`Vite did not resolve ${app}.`);
      }
      const browserAppId = `/@fs/${normalizePath(resolvedApp.id).replace(/^\/+/, "")}`;
      const acceptedApp = await acceptedDevelopmentApp(server, devEntry);
      expect(acceptedApp.id).toBe(resolvedApp.id);
      expect(acceptedApp.url).toBe(browserAppId);
    } finally {
      await server.close();
    }
  });

  test("serves an app resolved to an absolute Windows drive through /@fs/", async () => {
    const fixture = await createFixture({});
    const devEntry = "/@windows-widget/entry";
    const appSpecifier = "virtual:windows-app";
    const appId = "D:/shared/widgets/app.ts";
    const browserAppId = `/@fs/${appId}`;

    const server = await createServer({
      configFile: false,
      root: fixture.root,
      plugins: [
        fixtureAppPlugin(appSpecifier, appId),
        anywidgetBundle({ app: appSpecifier, outDir: fixture.outDir, devEntry }),
      ],
      server: { middlewareMode: true },
    });

    try {
      expect(await developmentImportSpecifiers(server, devEntry)).toContain(browserAppId);
      const acceptedApp = await acceptedDevelopmentApp(server, devEntry);
      expect(acceptedApp.id).toBe(appId);
    } finally {
      await server.close();
    }
  });

  test.each(["?", "#"])(
    "rejects a filesystem app path containing %s in build and development",
    async (delimiter) => {
      const appName = `app${delimiter}.ts`;

      const fixture = await createFixture({
        [appName]: `export default { render() {} };`,
      });

      const app = join(fixture.root, appName);
      const message = "app filesystem paths must not contain ? or #";

      await expect(
        build({
          configFile: false,
          root: fixture.root,
          logLevel: "silent",
          plugins: [anywidgetBundle({ app, outDir: fixture.outDir })],
        }),
      ).rejects.toThrow(message);

      const server = await createServer({
        configFile: false,
        root: fixture.root,
        logLevel: "silent",
        plugins: [anywidgetBundle({ app, outDir: fixture.outDir })],
        server: { middlewareMode: true },
      });

      try {
        await expect(server.transformRequest("/@anywidget-bundle/entry?anywidget")).rejects.toThrow(
          message,
        );
      } finally {
        await server.close();
      }
    },
  );

  test.each([
    [{ app: "", outDir: "dist" }, "app must be a non-empty"],
    [{ app: "app.ts", outDir: "" }, "outDir must be a non-empty"],
    [
      { app: "app.ts", devEntry: "/entry?widget", outDir: "dist" },
      "devEntry must be an absolute Vite path",
    ],
    [
      { app: "app.ts", devEntry: "/entry/", outDir: "dist" },
      "devEntry must be an absolute Vite path",
    ],
    [
      { app: "app.ts", devEntry: "/a//b", outDir: "dist" },
      "devEntry must be an absolute Vite path",
    ],
    [
      { app: "app.ts", devEntry: "/weather widget/entry", outDir: "dist" },
      "devEntry must be an absolute Vite path",
    ],
    [
      { app: "app.ts", devEntry: "/wëather/entry", outDir: "dist" },
      "devEntry must be an absolute Vite path",
    ],
    [{ app: "app.ts", outDir: "dist", output: null }, "output must be an object"],
  ])("rejects invalid options %#", (options, message) => {
    // @ts-expect-error Exercise invalid JavaScript configuration at the public boundary.
    expect(() => anywidgetBundle(options)).toThrow(message);
  });
});

async function createFixture(files: Readonly<Record<string, string>>) {
  const root = await mkdtemp(join(tmpdir(), "anywidget-bundle-"));
  temporaryDirectories.push(root);
  await Promise.all(
    Object.entries(files).map(async ([path, source]) => {
      const target = join(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, source, "utf8");
    }),
  );

  return { app: join(root, "app.ts"), outDir: join(root, "dist"), root };
}

async function buildFixture(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  overrides: Pick<AnyWidgetBundleOptions, "devEntry" | "output"> = {},
): Promise<void> {
  await build({
    configFile: false,
    logLevel: "silent",
    plugins: [anywidgetBundle({ app: fixture.app, outDir: fixture.outDir, ...overrides })],
    root: fixture.root,
  });
}

async function readManifest(outDir: string): Promise<Manifest> {
  const manifest: Manifest = JSON.parse(await readFile(join(outDir, "anywidget.json"), "utf8"));

  return manifest;
}

function createModel(send: (content: { path?: unknown }) => void): AnyModel {
  return {
    get() {
      return undefined;
    },
    off() {},
    on() {},
    save_changes() {},
    send,
    set() {},
    widget_manager: {
      async get_model() {
        throw new Error("This fixture has no child models.");
      },
    },
  };
}

function createExperimental(): Experimental {
  return {
    async invoke() {
      throw new Error("This fixture does not invoke commands.");
    },
  };
}

function createHost(): Host {
  return {
    async getModel() {
      throw new Error("This fixture has no child models.");
    },
    async getWidget() {
      throw new Error("This fixture does not render child widgets.");
    },
  };
}

async function developmentImportSpecifiers(
  server: ViteDevServer,
  devEntry: string,
): Promise<Array<string | undefined>> {
  const resolved = await server.pluginContainer.resolveId(`${devEntry}?anywidget`);

  if (!resolved) {
    throw new Error(`Vite did not resolve ${devEntry}.`);
  }
  const loaded = await server.pluginContainer.load(resolved.id);
  const source = isString(loaded) ? loaded : loaded?.code;

  if (!isString(source)) {
    throw new Error(`Vite did not load ${devEntry}.`);
  }
  await init;

  return parse(source)[0].map((record) => record.n);
}

async function acceptedDevelopmentApp(server: ViteDevServer, devEntry: string) {
  const url = `${devEntry}?anywidget`;
  const transformed = await server.transformRequest(url);

  if (!transformed) {
    throw new Error(`Vite did not transform ${devEntry}.`);
  }
  const entryModule = await server.moduleGraph.getModuleByUrl(url);
  const [acceptedApp] = entryModule?.acceptedHmrDeps ?? [];

  if (!acceptedApp) {
    throw new Error(`Vite did not register an HMR dependency for ${devEntry}.`);
  }

  if (!entryModule?.importedModules.has(acceptedApp)) {
    throw new Error(`The HMR dependency for ${devEntry} is not its imported app module.`);
  }

  return acceptedApp;
}

function fixtureAppPlugin(specifier: string, id: string): Plugin {
  return {
    name: `fixture-app:${specifier}`,
    resolveId(source) {
      if (source === specifier || source === id) {
        return id;
      }
    },
    load(resolvedId) {
      if (resolvedId === id) {
        return `export default { render() {} };`;
      }
    },
  };
}

function isBuiltWidgetModule(value: unknown): value is BuiltWidgetModule {
  return isObject(value) && "default" in value && isCallable(value.default);
}

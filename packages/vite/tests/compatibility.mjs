import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import anywidgetBundle from "anywidget-bundle";
import { build, createServer } from "vite";

const root = await mkdtemp(join(tmpdir(), "anywidget-bundle-node-"));

const app = join(root, "app.js");

const outDir = join(root, "dist");

await writeFile(
  app,
  `
    import "./widget.css";
    export default {
      async render({ el }) {
        const lazy = await import("./lazy.js");
        el.textContent = lazy.label;
      },
    };
  `,
  "utf8",
);

await writeFile(join(root, "lazy.js"), `export const label = "ready";\n`, "utf8");

await writeFile(join(root, "widget.css"), `.widget { color: rebeccapurple; }\n`, "utf8");

await build({
  configFile: false,
  logLevel: "silent",
  plugins: [anywidgetBundle({ app, outDir })],
  root,
});

const manifest = JSON.parse(await readFile(join(outDir, "anywidget.json"), "utf8"));

assert.deepEqual(
  {
    version: manifest.version,
    entry: manifest.entry,
    app: manifest.app,
    style: manifest.style,
  },
  {
    version: 2,
    entry: "index.js",
    app: "chunks/app.js",
    style: "widget.css",
  },
);

const modulePaths = Object.keys(manifest.modules);

assert.equal(modulePaths[0], manifest.app);

assert.ok(modulePaths.length >= 2);

assert.ok(
  modulePaths.slice(1).every((modulePath) => /^chunks\/chunk-[A-Za-z0-9_-]+\.js$/.test(modulePath)),
);

assert.ok(modulePaths.slice(1).every((modulePath) => !modulePath.includes("lazy")));

const bootstrap = await readFile(join(outDir, manifest.entry), "utf8");

assert.ok(Buffer.byteLength(bootstrap) < 64 * 1024);

assert.ok(bootstrap.includes(manifest.id));

assert.doesNotMatch(bootstrap, /PLACEHOLDER/);

assert.doesNotMatch(bootstrap, /(?:\bfrom\s*|\bimport\s*\(\s*)["']/);

assert.doesNotMatch(bootstrap, /rebeccapurple|el\.textContent/);

await Promise.all(
  Object.entries(manifest.modules).map(async ([modulePath, digest]) => {
    const source = await readFile(join(outDir, modulePath));
    assert.equal(createHash("sha256").update(source).digest("hex"), digest);
  }),
);

assert.ok((await stat(join(outDir, manifest.style))).isFile());

const devEntry = "/@compatibility-widget/entry";

const server = await createServer({
  configFile: false,
  logLevel: "silent",
  plugins: [anywidgetBundle({ app, devEntry, outDir })],
  root,
  server: { middlewareMode: true },
});

const modelController = new AbortController();

const viewController = new AbortController();

let disposeModel;

let disposeView;

try {
  const loaded = await server.ssrLoadModule(`${devEntry}?anywidget`);
  const definition = await loaded.default();
  const model = createModel();

  const experimental = {
    async invoke() {
      return [undefined, []];
    },
  };

  disposeModel = await definition.initialize({
    model,
    signal: modelController.signal,
    experimental,
  });
  const el = { textContent: "" };
  disposeView = await definition.render({
    model,
    el,
    signal: viewController.signal,
    experimental,
    host: {
      async getModel() {
        return model;
      },
      async getWidget() {
        throw new Error("The compatibility fixture does not render child widgets.");
      },
    },
  });
  assert.equal(el.textContent, "ready");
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

function createModel() {
  return {
    get() {
      return undefined;
    },
    set() {},
    on() {},
    off() {},
    save_changes() {},
    send() {},
    widget_manager: {
      async get_model() {
        return createModel();
      },
    },
  };
}

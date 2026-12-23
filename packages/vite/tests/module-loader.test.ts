import { isCallable, isString, isObject } from "../src/guards";
import { init, parse } from "es-module-lexer";
import { describe, expect, test, vi } from "vite-plus/test";

import { createModuleLoader } from "../src/module-loader";
import type { ModuleValue } from "./testing";

describe("bundle module loader", () => {
  test("retains evaluation failures and dependency identity", async () => {
    const source = moduleReader(
      new Map([
        ["chunks/app.js", 'import "./shared.js"; export default {};'],
        ["chunks/shared.js", 'throw new Error("dependency evaluation failed");'],
      ]),
    );

    const create = vi.fn<(source: string, path: string) => string>((source, path) =>
      dataModuleUrl(source, `evaluation-${path}`),
    );

    const loader = createModuleLoader("test", source.read, {
      createModuleUrl: create,
    });

    const first = await loader.import("chunks/app.js").catch((error: unknown) => error);
    await expect(loader.import("chunks/app.js")).rejects.toBe(first);
    expect(first).toBeInstanceOf(Error);
    expect(create).toHaveBeenCalledTimes(2);
    expect(source.requested).toEqual(["chunks/app.js", "chunks/shared.js"]);
  });

  test("requests sibling sources concurrently while preserving a shared dependency", async () => {
    const waiting = new Map<string, (source: string) => void>();
    const requested: Array<string> = [];

    const read = (path: string): Promise<string> => {
      requested.push(path);

      if (path === "chunks/app.js") {
        return Promise.resolve('import "./a.js"; import "./b.js";');
      }

      if (path === "chunks/shared.js") {
        return Promise.resolve("export const value = {};");
      }

      return new Promise((resolve) => {
        waiting.set(path, resolve);
      });
    };

    const loader = createModuleLoader("test", read, {
      createModuleUrl: (source, path) => dataModuleUrl(source, `parallel-${path}`),
    });

    const loaded = loader.import("chunks/app.js");
    await vi.waitFor(() => expect([...waiting.keys()]).toEqual(["chunks/a.js", "chunks/b.js"]));

    for (const resolve of waiting.values()) {
      resolve('import "./shared.js";');
    }
    await loaded;
    expect(requested.filter((path) => path === "chunks/shared.js")).toHaveLength(1);
  });
  test("retries a module after a read failure", async () => {
    let attempts = 0;

    const source = moduleReader(
      new Map([
        [
          "chunks/app.js",
          () => {
            attempts += 1;

            return attempts === 1
              ? { error: { code: "not_found", message: "Requested bundle module was not found." } }
              : `export default { render() {} };`;
          },
        ],
      ]),
    );

    const loader = createModuleLoader("test", source.read, {
      createModuleUrl: (source, path) => dataModuleUrl(source, `retry-${path}`),
    });

    await expect(loader.import("chunks/app.js")).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(loader.import("chunks/app.js")).resolves.toMatchObject({
      default: { render: expect.any(Function) },
    });
    expect(attempts).toBe(2);
  });

  test("imports the same URL again after the browser could not fetch a dependency", async () => {
    const source = moduleReader(
      new Map([["chunks/app.js", 'import "https://example.com/library.js"; export default {};']]),
    );

    const module = { default: {} };

    const importModule = vi
      .fn<(url: string) => Promise<object>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"))
      .mockResolvedValueOnce(module);

    const loader = createModuleLoader("test", source.read, {
      createModuleUrl: (_source, path) => `custom:${path}`,
      importModule,
    });

    await expect(loader.import("chunks/app.js")).rejects.toThrow("Failed to fetch");
    await expect(loader.import("chunks/app.js")).resolves.toBe(module);
    await expect(loader.import("chunks/app.js")).resolves.toBe(module);
    expect(importModule.mock.calls).toEqual([["custom:chunks/app.js"], ["custom:chunks/app.js"]]);
    expect(source.requested).toEqual(["chunks/app.js"]);
  });

  test("retains module URLs until disposal", async () => {
    const source = moduleReader(
      new Map([
        ["chunks/app.js", `import "./shared.js"; export default { render() {} };`],
        ["chunks/shared.js", `export const value = 1;`],
      ]),
    );

    const created: Array<string> = [];
    const revoked: Array<string> = [];
    const originalCreate = URL.createObjectURL.bind(URL);
    const originalRevoke = URL.revokeObjectURL.bind(URL);
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn<() => string>(() => {
        const url = `blob:module-${created.length}`;
        created.push(url);

        return url;
      }),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn<(url: string) => void>((url) => revoked.push(url)),
    });

    try {
      const loader = createModuleLoader("test", source.read, {
        importModule: async () => ({ default: { render() {} } }),
      });

      await loader.import("chunks/app.js");
      expect(created).toHaveLength(2);
      expect(revoked).toEqual([]);

      loader.dispose();
      expect(new Set(revoked)).toEqual(new Set(created));
    } finally {
      Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreate });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: originalRevoke });
    }
  });

  test("releases custom module URLs once", async () => {
    const source = moduleReader(
      new Map([
        ["chunks/app.js", `import "./shared.js"; export default { render() {} };`],
        ["chunks/shared.js", `export const value = 1;`],
      ]),
    );

    const created: Array<string> = [];
    const revoked: Array<string> = [];

    const loader = createModuleLoader("test", source.read, {
      createModuleUrl(_source, path) {
        const url = `custom:${path}`;
        created.push(url);

        return url;
      },
      importModule: async () => ({ default: { render() {} } }),
      revokeModuleUrl: (url) => revoked.push(url),
    });

    await loader.import("chunks/app.js");
    loader.dispose();
    loader.dispose();

    expect(new Set(revoked)).toEqual(new Set(created));
    expect(revoked).toHaveLength(created.length);
  });

  test("requests preloaded dependencies together with their importer", async () => {
    const waiting = new Map<string, (source: string) => void>();
    const requested: Array<string> = [];

    const loader = createModuleLoader(
      "test",
      (path) => {
        requested.push(path);

        return new Promise((resolve) => {
          waiting.set(path, resolve);
        });
      },
      { createModuleUrl: (source, path) => dataModuleUrl(source, `preload-${path}`) },
    );

    const loaded = loader.import("chunks/app.js", ["chunks/a.js", "chunks/b.js"]);
    expect(requested).toEqual(["chunks/app.js", "chunks/a.js", "chunks/b.js"]);

    waiting.get("chunks/b.js")?.("export const b = 2;");
    waiting.get("chunks/a.js")?.('import { b } from "./b.js"; export const a = b + 1;');
    waiting.get("chunks/app.js")?.('import { a } from "./a.js"; export default { value: a };');
    await expect(loaded).resolves.toMatchObject({ default: { value: 3 } });
    expect(requested).toHaveLength(3);
  });

  test("rejects imports that escape the bundle root", async () => {
    const source = moduleReader(
      new Map([["chunks/app.js", `import "../../outside.js"; export default { render() {} };`]]),
    );

    await expect(load(source.read, "escape")).rejects.toThrow("escapes the bundle root");
  });

  test("rejects static import cycles", async () => {
    const source = moduleReader(
      new Map([
        ["chunks/app.js", `import "./a.js"; export default { render() {} };`],
        ["chunks/a.js", `import "./b.js";`],
        ["chunks/b.js", `import "./a.js";`],
      ]),
    );

    await expect(load(source.read, "cycle")).rejects.toThrow(
      "Static anywidget bundle import cycle",
    );
  });

  test("keeps explicit web module imports native", async () => {
    const source = moduleReader(
      new Map([
        [
          "chunks/app.js",
          `export default { async render() { await import("https://example.com/module.js"); } };`,
        ],
      ]),
    );

    let rewritten = "";

    const loader = createModuleLoader("test", source.read, {
      createModuleUrl(moduleSource) {
        rewritten = moduleSource;

        return "data:text/javascript,export default {}";
      },
      importModule: async () => ({ default: { render() {} } }),
    });

    await loader.import("chunks/app.js");
    await init;
    const imports = parse(rewritten)[0];
    expect(imports.map((record) => record.n)).toContain("https://example.com/module.js");
  });
});

function load(read: (path: string) => Promise<string>, scope: string): Promise<object> {
  return createModuleLoader("test", read, {
    createModuleUrl: (source, path) => dataModuleUrl(source, `${scope}-${path}`),
  }).import("chunks/app.js");
}

type TestModuleReader = { read(path: string): Promise<string>; requested: Array<string> };

function moduleReader(modules: ReadonlyMap<string, ModuleValue>): TestModuleReader {
  const requested: Array<string> = [];

  return {
    requested,
    async read(path) {
      requested.push(path);
      const configured = modules.get(path);
      const value = isCallable(configured) ? configured() : configured;

      if (isObject(value) && value !== null && "error" in value) {
        throw Object.assign(new Error(value.error.message), { code: value.error.code });
      }

      return isString(value) ? value : "";
    },
  };
}

function dataModuleUrl(source: string, identity: string): string {
  return `data:text/javascript;base64,${btoa(source)}#${encodeURIComponent(identity)}`;
}

import { isCallable } from "../src/guards";
import type { AnyModel } from "@anywidget/types";

import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

import { loadAnyWidgetBundleApp } from "../src/runtime";
import type { AnyWidgetBundleApp, AnyWidgetBundleAppModule } from "../src/runtime";
import { renderProps, respondingModel } from "./testing";
import type { ModuleValue, TestState } from "./testing";

const APP = "chunks/app.js";

const COUNTER = `let count = 0;
export default { render({ el }) { count += 1; el.textContent = String(count); } };`;

const LAZY = new Map([
  [
    APP,
    `import { token } from "./shared.js";
    export default {
      async render({ el }) {
        const lazy = await import("./lazy.js");
        el.textContent = String(token === lazy.token);
      }
    };`,
  ],
  ["chunks/shared.js", "export const token = {};"],
  ["chunks/lazy.js", 'export { token } from "./shared.js";'],
]);

const controllers: Array<AbortController> = [];

let bundleId = 0;

beforeEach(() => {
  bundleId += 1;
});

afterEach(() => {
  vi.useRealTimers();

  for (const controller of controllers.splice(0)) {
    controller.abort();
  }
});

describe("anywidget bundle runtime", () => {
  test("requires the app module to have a default export", async () => {
    const backend = respondingModel(new Map([[APP, "export function render() {}"]]));

    await expect(loadApp(backend.model)).rejects.toThrow("must have a default export");
  });

  test("shares one module graph between the models of a bundle", async () => {
    const first = respondingModel(new Map([[APP, COUNTER]]));
    const second = respondingModel(new Map([[APP, COUNTER]]));
    const [firstApp, secondApp] = await Promise.all([loadApp(first.model), loadApp(second.model)]);

    expect(await rendered(firstApp, first.model)).toBe("1");
    expect(await rendered(secondApp, second.model)).toBe("2");
    expect([...first.requested, ...second.requested]).toEqual([APP]);
  });

  test("separates the graphs of two bundle ids", async () => {
    const first = respondingModel(new Map([[APP, COUNTER]]));
    const second = respondingModel(new Map([[APP, COUNTER]]));
    const firstApp = await loadApp(first.model, lifecycleSignal(), "separate-a");
    const secondApp = await loadApp(second.model, lifecycleSignal(), "separate-b");

    expect(await rendered(firstApp, first.model)).toBe("1");
    expect(await rendered(secondApp, second.model)).toBe("1");
    expect(second.requested).toEqual([APP]);
  });

  test("executes static, re-exported, and dynamic chunks", async () => {
    const modules = new Map<string, ModuleValue>([
      [
        "modules/main.mjs",
        `import { value } from "./static.mjs";
        export default {
          async render({ el }) {
            const dynamic = await import("./dynamic.mjs");
            el.textContent = value + " " + dynamic.value;
          }
        };`,
      ],
      ["modules/static.mjs", `export { value } from "../shared/value.mjs";`],
      ["shared/value.mjs", `export const value = "static";`],
      ["modules/dynamic.mjs", `export const value = "dynamic";`],
    ]);

    const backend = respondingModel(modules);
    const app = await loadApp(backend.model, lifecycleSignal(), undefined, "modules/main.mjs");

    expect(await rendered(app, backend.model)).toBe("static dynamic");
    expect(new Set(backend.requested)).toEqual(new Set(modules.keys()));
  });

  test("ignores import-looking text in strings and comments", async () => {
    const backend = respondingModel(
      new Map([
        [
          APP,
          `const text = "import './ghost.js' and import('./dynamic-ghost.js')";
          // import "./comment.js";
          export default { render({ el }) { el.textContent = text; } };`,
        ],
      ]),
    );

    const app = await loadApp(backend.model);

    expect(await rendered(app, backend.model)).toContain("ghost.js");
    expect(backend.requested).toEqual([APP]);
  });

  test("executes variable dynamic imports through the native module loader", async () => {
    const backend = respondingModel(
      new Map([
        [
          APP,
          `const url = "data:text/javascript,export const value = 'native'";
          export default {
            async render({ el }) { el.textContent = (await import(url)).value; }
          };`,
        ],
      ]),
    );

    expect(await rendered(await loadApp(backend.model), backend.model)).toBe("native");
  });

  test("loads a lazy chunk after the model that loaded the app is disposed", async () => {
    const first = respondingModel(LAZY);
    const second = respondingModel(LAZY);
    const controller = trackedController();
    await loadApp(first.model, controller.signal);
    const app = await loadApp(second.model);

    controller.abort();

    expect(await rendered(app, second.model)).toBe("true");
    expect(first.requested).toEqual([APP, "chunks/shared.js"]);
    expect(second.requested).toEqual(["chunks/lazy.js"]);
    expect(first.listenerCount).toBe(0);
  });

  test("moves an unanswered request to another model when its model is disposed", async () => {
    const first = respondingModel(LAZY, { respond: false });
    const second = respondingModel(LAZY);
    const controller = trackedController();
    const abandoned = loadApp(first.model, controller.signal);
    const loaded = loadApp(second.model);
    expect(first.requested).toEqual([APP]);

    controller.abort();

    await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    expect(await rendered(await loaded, second.model)).toBe("true");
    expect(first.listenerCount).toBe(0);
  });

  test("resumes a load that lost every model when the next one attaches", async () => {
    vi.useFakeTimers();
    const first = respondingModel(LAZY, { respond: false });
    const second = respondingModel(LAZY);
    const controller = trackedController();
    const abandoned = loadApp(first.model, controller.signal);
    controller.abort();
    await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);

    const app = await settled(loadApp(second.model));

    expect(await settled(rendered(app, second.model))).toBe("true");
    expect(second.listenerCount).toBe(1);
  });

  test("keeps an import promise stored by the app alive across models", async () => {
    const modules = new Map([
      [
        APP,
        `let lazy;
        export default {
          async render({ el }) { el.textContent = (await (lazy ??= import("./lazy.js"))).value; }
        };`,
      ],
      ["chunks/lazy.js", 'export const value = "loaded";'],
    ]);

    const first = respondingModel(modules, { respond: (path) => path !== "chunks/lazy.js" });
    const second = respondingModel(modules);
    const controller = trackedController();
    const app = await loadApp(first.model, controller.signal);
    const pending = rendered(app, first.model);
    await vi.waitFor(() => expect(first.requested).toContain("chunks/lazy.js"));
    controller.abort();
    // The request notices the disposal before another model exists.
    await new Promise((resolve) => {
      globalThis.setTimeout(resolve, 0);
    });

    expect(await rendered(await loadApp(second.model), second.model)).toBe("loaded");
    expect(await pending).toBe("loaded");
  });

  test("reports an abort raised by the app once", async () => {
    let attempts = 0;

    const source = () => {
      attempts += 1;

      return 'throw new DOMException("app fetch aborted", "AbortError"); export default {};';
    };

    const backend = respondingModel(new Map([[APP, source]]));

    await expect(loadApp(backend.model)).rejects.toThrow("app fetch aborted");
    expect(attempts).toBe(1);
  });

  test("keeps the graph when every model is gone", async () => {
    const first = respondingModel(new Map([[APP, COUNTER]]));
    const controller = trackedController();
    const app = await loadApp(first.model, controller.signal);
    await rendered(app, first.model);
    controller.abort();
    const second = respondingModel(new Map([[APP, COUNTER]]));

    expect(await rendered(await loadApp(second.model), second.model)).toBe("2");
    expect(second.requested).toEqual([]);
  });

  test("asks another model when one kernel refuses a module", async () => {
    const refused = { error: { code: "bundle_replaced", message: "The files changed." } };
    const healthy = respondingModel(LAZY);

    const stale = respondingModel(
      new Map<string, ModuleValue>([...LAZY, ["chunks/lazy.js", refused]]),
    );

    const app = await loadApp(healthy.model);
    // The most recent model carries the next request.
    await loadApp(stale.model);

    expect(await rendered(app, healthy.model)).toBe("true");
    expect(stale.requested).toEqual(["chunks/lazy.js"]);
    expect(healthy.requested).toContain("chunks/lazy.js");
  });

  test("reports the refusal when every kernel refuses a module", async () => {
    const refused = { error: { code: "not_found", message: "Missing." } };
    const first = respondingModel(new Map([[APP, refused]]));
    const second = respondingModel(new Map([[APP, refused]]));

    const results = await Promise.allSettled([loadApp(first.model), loadApp(second.model)]);

    for (const result of results) {
      expect(result).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
    }
  });

  test("overtakes a channel that stopped answering", async () => {
    vi.useFakeTimers();
    const live = respondingModel(LAZY);
    const app = await settled(loadApp(live.model));
    const dead = respondingModel(LAZY, { respond: false });
    await settled(loadApp(dead.model));

    const text = rendered(app, live.model);
    await vi.advanceTimersByTimeAsync(1100);

    expect(await text).toBe("true");
    expect(dead.requested).toEqual(["chunks/lazy.js"]);
    expect(live.requested).toEqual([APP, "chunks/shared.js", "chunks/lazy.js"]);
  });

  test("prefers the model that answered over a silent one", async () => {
    vi.useFakeTimers();

    const modules = new Map([
      [
        APP,
        `const chunks = [() => import("./a.js"), () => import("./b.js")];
        export default {
          async render({ el }) { el.textContent = (await chunks.shift()()).value; }
        };`,
      ],
      ["chunks/a.js", 'export const value = "a";'],
      ["chunks/b.js", 'export const value = "b";'],
    ]);

    const live = respondingModel(modules);
    const app = await settled(loadApp(live.model));
    const dead = respondingModel(modules, { respond: false });
    await settled(loadApp(dead.model));
    const first = rendered(app, live.model);
    await vi.advanceTimersByTimeAsync(1100);
    expect(await first).toBe("a");

    expect(await settled(rendered(app, live.model))).toBe("b");
    expect(dead.requested).toEqual(["chunks/a.js"]);
  });

  test("reports a refusal when the other models leave", async () => {
    vi.useFakeTimers();
    const refused = { error: { code: "not_found", message: "Missing." } };
    const refusing = respondingModel(new Map([[APP, refused]]));
    const silent = respondingModel(LAZY, { respond: false });
    const controller = trackedController();
    const abandoned = loadApp(silent.model, controller.signal).catch(() => undefined);
    const refusal = loadApp(refusing.model);
    await vi.advanceTimersByTimeAsync(1100);
    expect(refusing.requested).toEqual([APP]);
    controller.abort();

    await expect(refusal).rejects.toMatchObject({ code: "not_found" });
    await abandoned;
    expect(vi.getTimerCount()).toBe(0);
  });

  test("sends one more request when several models answer a probe", async () => {
    vi.useFakeTimers();
    const dead = respondingModel(LAZY, { respond: false });
    const loads = [loadApp(dead.model)];
    const live = Array.from({ length: 5 }, () => respondingModel(LAZY));

    for (const backend of live) {
      loads.push(loadApp(backend.model));
    }
    await vi.advanceTimersByTimeAsync(1500);
    await Promise.all(loads);

    const requested = live.flatMap((backend) => backend.requested);
    expect(requested.filter((path) => path === APP)).toHaveLength(1);
  });

  test("never repeats a request that a slow kernel still answers in order", async () => {
    vi.useFakeTimers();
    const slow = { delays: { [APP]: 8000, probe: 7500 } };
    const first = respondingModel(new Map([[APP, COUNTER]]), slow);
    const second = respondingModel(new Map([[APP, COUNTER]]), slow);
    const loads = Promise.all([loadApp(first.model), loadApp(second.model)]);
    await vi.advanceTimersByTimeAsync(8100);
    await loads;

    expect(second.probes).toBe(1);
    expect([...first.requested, ...second.requested]).toEqual([APP]);
  });

  test("times out when no model answers", async () => {
    vi.useFakeTimers();
    const silent = respondingModel(LAZY, { respond: false });

    await Promise.all([
      expect(loadApp(silent.model)).rejects.toMatchObject({ code: "timeout" }),
      vi.advanceTimersByTimeAsync(30_000),
    ]);
  });

  test("gives a later model the full wait on a silent kernel", async () => {
    vi.useFakeTimers();
    const first = respondingModel(LAZY, { respond: false });
    const earlier = loadApp(first.model);
    await vi.advanceTimersByTimeAsync(28_000);
    const second = respondingModel(LAZY, { delays: { probe: 20_000 } });
    const later = loadApp(second.model);
    await vi.advanceTimersByTimeAsync(22_000);

    await expect(Promise.all([earlier, later])).resolves.toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("shares an evaluation failure and starts over for the next model", async () => {
    const revoked: Array<string> = [];
    let attempts = 0;

    const source = () => {
      attempts += 1;

      return attempts === 1 ? 'throw new RangeError("top level");' : COUNTER;
    };

    const first = respondingModel(new Map([[APP, source]]));
    const second = respondingModel(new Map([[APP, source]]));
    const onRevoke = (url: string) => revoked.push(url);

    const failures = await Promise.allSettled(
      [first, second].map(({ model }) =>
        loadApp(model, lifecycleSignal(), undefined, APP, onRevoke),
      ),
    );

    expect(failures.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(attempts).toBe(1);
    expect(revoked).toHaveLength(1);

    const third = respondingModel(new Map([[APP, source]]));
    expect(await rendered(await loadApp(third.model), third.model)).toBe("1");
  });
});

type RenderableApp = AnyWidgetBundleApp<TestState> & {
  render: NonNullable<AnyWidgetBundleApp<TestState>["render"]>;
};

async function loadApp(
  model: AnyModel<TestState>,
  signal: AbortSignal = lifecycleSignal(),
  id = `bundle-${bundleId}`,
  app = APP,
  revokeModuleUrl: (url: string) => void = () => {},
): Promise<RenderableApp> {
  const loaded = await loadAnyWidgetBundleApp<TestState>(model, { id, app, preload: [] }, signal, {
    createModuleUrl: (source, path) => dataModuleUrl(source, `${id}-${path}`),
    revokeModuleUrl,
  });

  const definition = await instantiate(loaded);

  if (!isRenderable(definition)) {
    throw new Error("Expected a render lifecycle");
  }

  return definition;
}

function isRenderable(app: AnyWidgetBundleApp<TestState>): app is RenderableApp {
  return app.render !== undefined;
}

async function rendered(app: RenderableApp, model: AnyModel<TestState>): Promise<string | null> {
  const el = document.createElement("div");
  await app.render(renderProps(model, el, lifecycleSignal()));

  return el.textContent;
}

async function settled<Value>(operation: Promise<Value>): Promise<Value> {
  await vi.advanceTimersByTimeAsync(10);

  return operation;
}

async function instantiate(
  module: AnyWidgetBundleAppModule<TestState>,
): Promise<AnyWidgetBundleApp<TestState>> {
  return isCallable(module) ? await module() : module;
}

function dataModuleUrl(source: string, identity: string): string {
  return `data:text/javascript;base64,${btoa(source)}#${encodeURIComponent(identity)}`;
}

function lifecycleSignal(): AbortSignal {
  return trackedController().signal;
}

function trackedController(): AbortController {
  const controller = new AbortController();
  controllers.push(controller);

  return controller;
}

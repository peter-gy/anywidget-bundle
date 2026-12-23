import { isCallable } from "../src/guards";
import type { AnyWidget } from "@anywidget/types";

import { describe, expect, test, vi } from "vite-plus/test";
import type { Mock } from "vite-plus/test";

import { createAnyWidgetBundleDevelopmentEntry } from "../src/dev";
import { createModel, initializeProps, renderProps } from "./testing";
import type { App, Initialize, Render, TestState } from "./testing";

describe("anywidget bundle development entry", () => {
  test("instantiates factories per model and preserves lifecycle props", async () => {
    const initialize = vi.fn<Initialize>();

    const render = vi.fn<Render>((props) => {
      props.el.textContent = "ready";
    });

    const factory = vi.fn<() => Promise<App>>(async () => ({ initialize, render }));
    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>(factory);
    const firstModel = createModel({});
    const secondModel = createModel({});
    const first = await widgetDefinition(entry.widget);
    const second = await widgetDefinition(entry.widget);
    const firstInitialization = initializeProps(firstModel, new AbortController().signal);
    const secondInitialization = initializeProps(secondModel, new AbortController().signal);

    await first.initialize?.(firstInitialization);
    await second.initialize?.(secondInitialization);

    const view = renderProps(
      firstModel,
      document.createElement("div"),
      new AbortController().signal,
    );

    await first.render?.(view);

    expect(factory).toHaveBeenCalledTimes(2);
    expect(initialize.mock.calls[0]?.[0].experimental).toBe(firstInitialization.experimental);
    expect(render.mock.calls[0]?.[0].experimental).toBe(view.experimental);
    expect(render.mock.calls[0]?.[0].host).toBe(view.host);
    expect(view.el.textContent).toBe("ready");
    await entry.dispose();
  });

  test("rejects object-valued initialization exports", async () => {
    const app = {
      initialize: () => ({ ready: true }),
    };

    // @ts-expect-error Exercise an invalid JavaScript initializer result.
    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>(app);
    const definition = await widgetDefinition(entry.widget);

    const model = createModel({});
    void definition.initialize?.(initializeProps(model, new AbortController().signal));
    await expect(
      definition.render?.(
        renderProps(model, document.createElement("div"), new AbortController().signal),
      ),
    ).rejects.toThrow("initialize must return a cleanup function or nothing");
  });

  test("aborts application signals when callable cleanup runs", async () => {
    let initializeSignal: AbortSignal | undefined;
    let renderSignal: AbortSignal | undefined;
    const initializeCleanup = vi.fn<() => void>();
    const renderCleanup = vi.fn<() => void>();

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({
      initialize(props) {
        initializeSignal = props.signal;

        return initializeCleanup;
      },
      render(props) {
        renderSignal = props.signal;

        return renderCleanup;
      },
    });

    const definition = await widgetDefinition(entry.widget);
    const model = createModel({});

    const modelCleanup = definition.initialize?.(
      initializeProps(model, new AbortController().signal),
    );

    const viewCleanup = await definition.render?.(
      renderProps(model, document.createElement("div"), new AbortController().signal),
    );

    expect(initializeSignal?.aborted).toBe(false);
    expect(renderSignal?.aborted).toBe(false);
    await entry.dispose();

    expect(initializeSignal?.aborted).toBe(true);
    expect(renderSignal?.aborted).toBe(true);
    expect(initializeCleanup).toHaveBeenCalledOnce();
    expect(renderCleanup).toHaveBeenCalledOnce();

    if (!isCallable(modelCleanup) || !isCallable(viewCleanup)) {
      throw new Error("Expected lifecycle cleanup functions");
    }

    await viewCleanup();
    await modelCleanup();
    expect(initializeCleanup).toHaveBeenCalledOnce();
    expect(renderCleanup).toHaveBeenCalledOnce();
  });

  test("restarts active models and views when the app updates", async () => {
    const firstInitializeCleanup = vi.fn<() => void>();
    const firstRenderCleanup = vi.fn<() => void>();
    const secondInitializeCleanup = vi.fn<() => void>();
    const secondRenderCleanup = vi.fn<() => void>();

    const firstRender = vi.fn<Render>(({ el }) => {
      el.textContent = "first";

      return firstRenderCleanup;
    });

    const secondRender = vi.fn<Render>(({ el }) => {
      el.textContent = "second";

      return secondRenderCleanup;
    });

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({
      initialize: () => firstInitializeCleanup,
      render: firstRender,
    });

    const definition = await widgetDefinition(entry.widget);
    const model = createModel({});
    const modelController = new AbortController();
    const viewController = new AbortController();
    const el = document.createElement("div");

    const modelCleanup = await definition.initialize?.(
      initializeProps(model, modelController.signal),
    );

    const viewCleanup = await definition.render?.(renderProps(model, el, viewController.signal));

    await entry.update({ initialize: () => secondInitializeCleanup, render: secondRender });

    expect(firstInitializeCleanup).toHaveBeenCalledOnce();
    expect(firstRenderCleanup).toHaveBeenCalledOnce();
    expect(secondRender).toHaveBeenCalledOnce();
    expect(el.textContent).toBe("second");

    if (!isCallable(viewCleanup) || !isCallable(modelCleanup)) {
      throw new Error("Expected development lifecycle cleanup functions");
    }

    await viewCleanup();
    await modelCleanup();
    expect(secondRenderCleanup).toHaveBeenCalledOnce();
    expect(secondInitializeCleanup).toHaveBeenCalledOnce();
  });

  test("keeps unrelated shared-model listeners across view cleanup and hot updates", async () => {
    const model = createModel({});
    const unrelatedListener = vi.fn<() => void>();
    const viewListeners: Array<Mock<() => void>> = [];
    const viewCleanups: Array<Mock<() => void>> = [];
    model.on("change:_source", unrelatedListener);

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({
      render({ model }) {
        const listener = vi.fn<() => void>();
        const cleanup = vi.fn<() => void>(() => model.off("change:_source", listener));
        model.on("change:_source", listener);
        viewListeners.push(listener);
        viewCleanups.push(cleanup);

        return cleanup;
      },
    });

    const definition = await widgetDefinition(entry.widget);
    await definition.initialize?.(initializeProps(model, new AbortController().signal));

    const firstViewCleanup = await definition.render?.(
      renderProps(model, document.createElement("div"), new AbortController().signal),
    );

    await definition.render?.(
      renderProps(model, document.createElement("div"), new AbortController().signal),
    );

    if (!isCallable(firstViewCleanup)) {
      throw new Error("Expected a development view cleanup function");
    }

    await firstViewCleanup();
    model.set("_source", "after-view-cleanup");

    expect(unrelatedListener).toHaveBeenCalledOnce();
    expect(viewListeners[0]).not.toHaveBeenCalled();
    expect(viewListeners[1]).toHaveBeenCalledOnce();

    await entry.update({ render: vi.fn<Render>() });
    model.set("_source", "after-hot-update");

    expect(unrelatedListener).toHaveBeenCalledTimes(2);
    expect(viewListeners[0]).not.toHaveBeenCalled();
    expect(viewListeners[1]).toHaveBeenCalledOnce();
    expect(viewCleanups[0]).toHaveBeenCalledOnce();
    expect(viewCleanups[1]).toHaveBeenCalledOnce();
    await entry.dispose();
  });

  test("removes an aborted model before later updates", async () => {
    const firstCleanup = vi.fn<() => void>();
    const nextInitialize = vi.fn<Initialize>();

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({
      initialize: () => firstCleanup,
    });

    const definition = await widgetDefinition(entry.widget);
    const controller = new AbortController();
    const model = createModel({});
    void definition.initialize?.(initializeProps(model, controller.signal));
    await definition.render?.(renderProps(model, document.createElement("div"), controller.signal));

    controller.abort();
    await entry.update({ initialize: nextInitialize });
    await entry.dispose();

    expect(firstCleanup).toHaveBeenCalledOnce();
    expect(nextInitialize).not.toHaveBeenCalled();
  });

  test("disposes active models and views once and excludes them from later updates", async () => {
    const initializeCleanup = vi.fn<() => void>();
    const renderCleanup = vi.fn<() => void>();
    const nextInitialize = vi.fn<Initialize>();

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({
      initialize: () => initializeCleanup,
      render: () => renderCleanup,
    });

    const definition = await widgetDefinition(entry.widget);
    const modelController = new AbortController();
    const viewController = new AbortController();
    const model = createModel({});

    const modelCleanup = await definition.initialize?.(
      initializeProps(model, modelController.signal),
    );

    const viewCleanup = await definition.render?.(
      renderProps(model, document.createElement("div"), viewController.signal),
    );

    await entry.dispose();
    await entry.update({ initialize: nextInitialize });

    expect(initializeCleanup).toHaveBeenCalledOnce();
    expect(renderCleanup).toHaveBeenCalledOnce();
    expect(nextInitialize).not.toHaveBeenCalled();

    if (!isCallable(viewCleanup) || !isCallable(modelCleanup)) {
      throw new Error("Expected development lifecycle cleanup functions");
    }

    await viewCleanup();
    await modelCleanup();
    modelController.abort();
    viewController.abort();

    expect(initializeCleanup).toHaveBeenCalledOnce();
    expect(renderCleanup).toHaveBeenCalledOnce();
  });

  test("waits for delayed initialization before final listener cleanup", async () => {
    let releaseInitialize!: () => void;
    let disposalSettled = false;
    const listener = vi.fn<() => void>();
    const cleanup = vi.fn<() => void>();

    const initialize = vi.fn<Initialize>(async ({ model }) => {
      await new Promise<void>((resolve) => {
        releaseInitialize = resolve;
      });
      model.on("change:_source", listener);

      return () => {
        model.off("change:_source", listener);
        cleanup();
      };
    });

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({ initialize });
    const definition = await widgetDefinition(entry.widget);
    const model = createModel({});

    const initialization = definition.initialize?.(
      initializeProps(model, new AbortController().signal),
    );

    await vi.waitFor(() => expect(initialize).toHaveBeenCalledOnce());

    const disposal = entry.dispose().then(() => {
      disposalSettled = true;
    });

    const repeatedDisposal = entry.dispose();
    await Promise.resolve();
    expect(disposalSettled).toBe(false);
    releaseInitialize();
    await Promise.all([initialization, disposal, repeatedDisposal]);

    model.set("_source", "after-disposal");
    expect(listener).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  test("waits for delayed render before final listener cleanup", async () => {
    let releaseRender!: () => void;
    let disposalSettled = false;
    const listener = vi.fn<() => void>();
    const cleanup = vi.fn<() => void>();

    const render = vi.fn<Render>(async ({ model }) => {
      await new Promise<void>((resolve) => {
        releaseRender = resolve;
      });
      model.on("change:_source", listener);

      return () => {
        model.off("change:_source", listener);
        cleanup();
      };
    });

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({ render });
    const definition = await widgetDefinition(entry.widget);
    const model = createModel({});
    await definition.initialize?.(initializeProps(model, new AbortController().signal));

    const rendering = definition.render?.(
      renderProps(model, document.createElement("div"), new AbortController().signal),
    );

    await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());

    const disposal = entry.dispose().then(() => {
      disposalSettled = true;
    });

    await Promise.resolve();
    expect(disposalSettled).toBe(false);
    releaseRender();
    await Promise.all([rendering, disposal]);

    model.set("_source", "after-disposal");
    expect(listener).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  test("runs initialization cleanup once when model abort races an update", async () => {
    let releaseCleanup!: () => void;

    const initializeCleanup = vi.fn<() => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          releaseCleanup = resolve;
        }),
    );

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({
      initialize: () => initializeCleanup,
    });

    const definition = await widgetDefinition(entry.widget);
    const modelController = new AbortController();
    const model = createModel({});
    void definition.initialize?.(initializeProps(model, modelController.signal));
    await definition.render?.(
      renderProps(model, document.createElement("div"), modelController.signal),
    );

    const update = entry.update({ initialize: vi.fn<Initialize>() });
    await vi.waitFor(() => expect(initializeCleanup).toHaveBeenCalledOnce());
    modelController.abort();
    releaseCleanup();
    await update;

    expect(initializeCleanup).toHaveBeenCalledOnce();
  });

  test("settles cleanup failures after an abort", async () => {
    const cleanup = vi.fn<() => Promise<void>>(async () => {
      throw new Error("cleanup failed");
    });

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({ initialize: () => cleanup });
    const definition = await widgetDefinition(entry.widget);
    const controller = new AbortController();
    const model = createModel({});
    void definition.initialize?.(initializeProps(model, controller.signal));
    await definition.render?.(renderProps(model, document.createElement("div"), controller.signal));

    controller.abort();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
  });

  test("runs initialization cleanup when a view cleanup rejects", async () => {
    const initializeCleanup = vi.fn<() => void>();

    const renderCleanup = vi.fn<() => Promise<void>>(async () => {
      throw new Error("render cleanup failed");
    });

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({
      initialize: () => initializeCleanup,
      render: () => renderCleanup,
    });

    const definition = await widgetDefinition(entry.widget);
    const model = createModel({});
    await definition.initialize?.(initializeProps(model, new AbortController().signal));
    await definition.render?.(
      renderProps(model, document.createElement("div"), new AbortController().signal),
    );

    await expect(entry.dispose()).rejects.toThrow("render cleanup failed");

    expect(renderCleanup).toHaveBeenCalledOnce();
    expect(initializeCleanup).toHaveBeenCalledOnce();
  });

  test("waits for every model cleanup before surfacing a failure", async () => {
    let releaseCleanup!: () => void;

    const firstCleanup = vi.fn<() => Promise<void>>(async () => {
      throw new Error("first cleanup failed");
    });

    const secondCleanup = vi.fn<() => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          releaseCleanup = resolve;
        }),
    );

    const factory = vi
      .fn<() => App>()
      .mockReturnValueOnce({ initialize: () => firstCleanup })
      .mockReturnValueOnce({
        initialize: () => secondCleanup,
      });

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>(factory);
    const first = await widgetDefinition(entry.widget);
    const second = await widgetDefinition(entry.widget);
    await first.initialize?.(initializeProps(createModel({}), new AbortController().signal));
    await second.initialize?.(initializeProps(createModel({}), new AbortController().signal));
    await first.render?.(
      renderProps(createModel({}), document.createElement("div"), new AbortController().signal),
    );
    await second.render?.(
      renderProps(createModel({}), document.createElement("div"), new AbortController().signal),
    );

    const disposal = entry.dispose();
    await vi.waitFor(() => expect(secondCleanup).toHaveBeenCalledOnce());
    releaseCleanup();

    await expect(disposal).rejects.toThrow("first cleanup failed");
    expect(firstCleanup).toHaveBeenCalledOnce();
    expect(secondCleanup).toHaveBeenCalledOnce();
  });

  test("finishes view cleanup before initialization cleanup starts", async () => {
    let releaseViewCleanup!: () => void;
    const events: Array<string> = [];

    const initializeCleanup = vi.fn<() => void>(() => {
      events.push("initialize");
    });

    const renderCleanup = vi.fn<() => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          events.push("view:start");
          releaseViewCleanup = () => {
            events.push("view:end");
            resolve();
          };
        }),
    );

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({
      initialize: () => initializeCleanup,
      render: () => renderCleanup,
    });

    const definition = await widgetDefinition(entry.widget);
    const model = createModel({});
    await definition.initialize?.(initializeProps(model, new AbortController().signal));
    await definition.render?.(
      renderProps(model, document.createElement("div"), new AbortController().signal),
    );

    const disposal = entry.dispose();
    await vi.waitFor(() => expect(renderCleanup).toHaveBeenCalledOnce());
    expect(events).toEqual(["view:start"]);
    releaseViewCleanup();
    await disposal;

    expect(events).toEqual(["view:start", "view:end", "initialize"]);
    expect(initializeCleanup).toHaveBeenCalledOnce();
  });

  test("waits for every rerender before surfacing a view failure", async () => {
    let releaseRender!: () => void;
    const lateCleanup = vi.fn<() => void>();

    const nextRender = vi.fn<Render>(({ el }) => {
      if (el.dataset.result === "failure") {
        throw new Error("rerender failed");
      }

      return new Promise<() => void>((resolve) => {
        releaseRender = () => resolve(lateCleanup);
      });
    });

    const entry = createAnyWidgetBundleDevelopmentEntry<TestState>({ render: vi.fn<Render>() });
    const definition = await widgetDefinition(entry.widget);
    const model = createModel({});
    await definition.initialize?.(initializeProps(model, new AbortController().signal));
    const failing = document.createElement("div");
    failing.dataset.result = "failure";
    const pending = document.createElement("div");
    pending.dataset.result = "pending";
    await definition.render?.(renderProps(model, failing, new AbortController().signal));
    await definition.render?.(renderProps(model, pending, new AbortController().signal));

    const update = entry.update({ render: nextRender });
    await vi.waitFor(() => expect(nextRender).toHaveBeenCalledTimes(2));
    releaseRender();
    await expect(update).rejects.toThrow("rerender failed");
    await entry.dispose();

    expect(lateCleanup).toHaveBeenCalledOnce();
  });
});

async function widgetDefinition(widget: AnyWidget<TestState>) {
  return isCallable(widget) ? await widget() : widget;
}

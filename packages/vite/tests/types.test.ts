import type { AnyWidgetBundleAppModule } from "../src/index";
import { describe, expect, test } from "vite-plus/test";
import type { TestState } from "./testing";

describe("AnyWidgetBundleAppModule export", () => {
  test("accepts the supported bundle app shapes", () => {
    const definitions = [
      { initialize: () => undefined },
      { initialize: () => () => undefined },
      { render: () => undefined },
      () => ({ render: () => undefined }),
      async () => ({ initialize: () => undefined }),
    ] satisfies Array<AnyWidgetBundleAppModule<TestState>>;

    expect(definitions).toHaveLength(5);
  });

  test("rejects definitions outside the bundle lifecycle contract", () => {
    // @ts-expect-error A bundle app must provide initialize or render.
    const empty: AnyWidgetBundleAppModule<TestState> = {};

    const objectResult: AnyWidgetBundleAppModule<TestState> = {
      // @ts-expect-error Bundle initialization cannot return an object.
      initialize: () => ({ ready: true }),
    };

    expect([empty, objectResult]).toHaveLength(2);
  });
});

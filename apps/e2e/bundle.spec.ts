declare global {
  interface Window {
    bundleUrls: Set<string>;
    bundleEvents: Array<string>;
    bundleStalled?: boolean;
  }
}

type Traffic = { bytes: number; requests: Array<string> };

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";

async function openNotebook(page: Page, name: string) {
  await page.goto(`http://127.0.0.1:27354/lab/workspaces/${name}/tree/${name}.ipynb?reset`);
  await expect(page.getByRole("tab", { name: `${name}.ipynb`, exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("button", { name: "Bundle E2E | Idle", exact: true })).toBeVisible();
}

async function runCell(page: Page, source: string) {
  await page.getByRole("textbox").filter({ hasText: source }).click();
  await page.getByRole("button", { name: /Run this cell and advance/ }).click();
}

async function expectOutput(page: Page, text: string) {
  const output = page.locator(".jp-OutputArea-output").filter({ hasText: text });
  await expect(output).toBeVisible();

  return output;
}

function fixture(page: Page, label: string) {
  return page.locator(`.bundle-fixture[data-label="${label}"]`);
}

async function shutdown(page: Page) {
  await page.getByRole("menuitem", { name: "Kernel", exact: true }).click();
  await page.getByRole("menuitem", { name: /Shut Down Kernel/ }).click();
  await expect(page.getByRole("button", { name: "No Kernel", exact: true })).toBeVisible();
}

test("models of one build share a module graph that outlives them", async ({ page }, info) => {
  const errors: Array<Error> = [];
  page.on("pageerror", (error) => errors.push(error));
  await openNotebook(page, "production");
  await page.evaluate(() => {
    const originalCreate = URL.createObjectURL.bind(URL);
    const originalRevoke = URL.revokeObjectURL.bind(URL);
    const active = new Set<string>();
    Object.assign(globalThis, { bundleUrls: active });
    URL.createObjectURL = (blob) => {
      const url = originalCreate(blob);

      if ("type" in blob && blob.type === "text/javascript") {
        active.add(url);
      }

      return url;
    };

    URL.revokeObjectURL = (url) => {
      active.delete(url);
      originalRevoke(url);
    };
  });
  await runCell(page, "first = Widget");
  const views = page.locator(".bundle-fixture");
  await expect(views).toHaveCount(4);

  const [first, firstAgain, second, other] = await views.evaluateAll((nodes) =>
    nodes.map((node) => ({
      token: node.getAttribute("data-token"),
      instance: node.getAttribute("data-instance"),
      variant: node.getAttribute("data-variant"),
    })),
  );

  // Module state is shared, while the factory ran once for each model.
  expect(firstAgain).toEqual(first);
  expect(second?.token).toBe(first?.token);
  expect(second?.instance).not.toBe(first?.instance);
  expect(other?.token).not.toBe(first?.token);
  expect(other?.variant).toBe("second");
  expect(await views.first().evaluate((el) => getComputedStyle(el).backgroundImage)).toContain(
    "data:image/svg+xml",
  );
  await views.nth(0).getByRole("button").click();
  await views.nth(1).getByRole("button").click();
  await views.nth(2).getByRole("button").click();
  await views.nth(3).getByRole("button").click();
  await expect(
    page.getByRole("button", { name: "shared identity: true", exact: true }),
  ).toHaveCount(4);
  await runCell(page, "import json");
  await expectOutput(page, "TRANSPORT");
  await page.screenshot({ path: info.outputPath("production.png"), fullPage: true });
  await runCell(page, "first.close()");
  await expect(views).toHaveCount(0);

  // Two builds with an app, a shared chunk, and a lazy chunk each.
  await expect.poll(() => page.evaluate(() => window.bundleUrls.size)).toBe(6);
  await runCell(page, "again = [Widget");
  await expect(views).toHaveCount(3);
  await expect(fixture(page, "again-1")).toHaveAttribute("data-token", first?.token ?? "");
  await runCell(page, "assert traffic(again)");
  await expectOutput(page, "REUSED");
  expect(await page.evaluate(() => window.bundleUrls.size)).toBe(6);
  expect(errors).toEqual([]);
  await shutdown(page);
});

test("a model keeps loading modules after the model that loaded the graph is disposed", async ({
  page,
}) => {
  await openNotebook(page, "disposal");
  await runCell(page, "loader = Widget");
  await expect(page.locator(".bundle-fixture")).toHaveCount(2);
  await runCell(page, "loader_requests =");
  await expect(fixture(page, "loader")).toHaveCount(0);
  await fixture(page, "survivor").getByRole("button").click();
  await expect(page.getByRole("button", { name: "shared identity: true" })).toBeVisible();
  await runCell(page, "assert len(loader_requests)");
  await expectOutput(page, "HANDED OVER");
  await runCell(page, "leaving = SecondBuild");
  await expect(fixture(page, "staying")).toBeVisible();
  await runCell(page, "assert staying.bundle_status");
  await expectOutput(page, "FAILED OVER");
  await shutdown(page);
});

test("models overtake a channel that never answers", async ({ page }) => {
  await openNotebook(page, "silent");
  await runCell(page, "silent = Widget");
  await expect(fixture(page, "live-3")).toBeVisible();
  await runCell(page, "from collections import Counter");
  await expectOutput(page, "OVERTAKEN");
  await shutdown(page);
});

test("two kernels share a graph and one survives the restart of the other", async ({ page }) => {
  await openNotebook(page, "kernel-b");
  await runCell(page, "b = Widget");
  await expect(fixture(page, "kernel-b")).toBeVisible();
  const token = await fixture(page, "kernel-b").getAttribute("data-token");
  await page.getByRole("listitem", { name: /kernel-a\.ipynb/ }).dblclick();
  await expect(page.getByRole("button", { name: "Bundle E2E | Idle", exact: true })).toBeVisible();
  await runCell(page, "a = Widget");
  await expect(fixture(page, "kernel-a")).toHaveAttribute("data-token", token ?? "");

  // JupyterLab keeps the models of a restarted kernel without a destroy event,
  // so the newest channel on the page is now a dead one.
  await page.getByRole("menuitem", { name: "Kernel", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Restart Kernel…/ }).click();
  await page.getByRole("button", { name: "Confirm Kernel Restart" }).click();
  await expect(page.getByRole("button", { name: "Bundle E2E | Idle", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "kernel-b.ipynb", exact: true }).click();
  await fixture(page, "kernel-b").getByRole("button").click();
  await expect(page.getByRole("button", { name: "shared identity: true" })).toBeVisible();
  await runCell(page, 'print("KERNEL B"');
  await expectOutput(page, "KERNEL B 3 ready");
  await shutdown(page);
  await page.getByRole("tab", { name: "kernel-a.ipynb", exact: true }).click();
  await shutdown(page);
});

test("Python receives original failures before the app diagnostic layer exists", async ({
  page,
}) => {
  await openNotebook(page, "failures");
  await runCell(page, "failures = [");
  await expectOutput(page, "FAILURES CREATED");
  await runCell(page, "async def failed");
  await Promise.all(
    [
      "ERROR transport load",
      "ERROR evaluate-1 load",
      "ERROR evaluate-2 load",
      "ERROR initialize initialize",
      "ERROR render render",
      "ERROR headless initialize",
      "OTHERS UNAFFECTED",
    ].map((message) => expectOutput(page, message)),
  );
  await runCell(page, 'print("FAILURES CLOSED")');
  await expectOutput(page, "FAILURES CLOSED");
  await shutdown(page);
});

test("Vite initialization receives Python replies and hot replacement cancels a stalled generation", async ({
  page,
}) => {
  const errors: Array<Error> = [];
  page.on("pageerror", (error) => errors.push(error));
  const appPath = new URL("../../dist/e2e/consumer/app.js", import.meta.url);
  const source = await readFile(appPath, "utf8");

  try {
    await openNotebook(page, "development");
    await runCell(page, "live = DevWidget");
    await expect(page.locator('.bundle-fixture[data-label="live"]')).toBeVisible();
    await page.waitForFunction(() => window.bundleStalled);
    await writeFile(
      appPath,
      source.replace('model.get("fault") === "stall"', "false").replace(": ready", ": updated"),
    );
    await expect(page.getByText("stalled: updated", { exact: true })).toBeVisible();
    await expect(page.getByText("live: updated", { exact: true })).toBeVisible();

    const events = await page.evaluate(() => window.bundleEvents);

    expect(events.indexOf("stalled:cleanup")).toBeLessThan(events.indexOf("stalled:initialize"));
    expect(events.indexOf("live:cleanup")).toBeLessThan(events.lastIndexOf("live:initialize"));
    await runCell(page, "assert live.bundle_status");
    await expect(
      page.locator(".jp-OutputArea-output").filter({ hasText: "DEVELOPMENT READY" }),
    ).toBeVisible();
    await runCell(page, "live.close()");
    await expect(page.locator(".bundle-fixture")).toHaveCount(0);
    expect(errors).toEqual([]);
    await shutdown(page);
  } finally {
    await writeFile(appPath, source);
  }
});

test("20 models transfer the modules of one", async ({ page }, info) => {
  const measure = async (size: number): Promise<Traffic> => {
    await openNotebook(page, `scale-${size}`);
    await runCell(page, "widgets = [Widget");
    await expect(page.locator(".bundle-fixture")).toHaveCount(size);
    await runCell(page, "import json");
    const output = await expectOutput(page, "SCALE {");
    const traffic: Traffic = JSON.parse((await output.innerText()).split("SCALE ")[1]!.trim());
    await shutdown(page);

    return traffic;
  };

  const one = await measure(1);
  const twenty = await measure(20);
  expect(one.requests).toHaveLength(2);
  expect(twenty).toEqual(one);
  await info.attach("startup-metrics", {
    body: JSON.stringify({ 1: one, 20: twenty }, null, 2),
    contentType: "application/json",
  });
});

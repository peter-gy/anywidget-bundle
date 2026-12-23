import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const APP = "http://127.0.0.1:27356";

type Traffic = { bytes: number; requests: Array<string> };

type Report = { first: Traffic; others: Traffic; second_build: Traffic; states: Array<string> };

async function openApp(page: Page, views: number) {
  let received = 0;

  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      received += payload.length;
    }),
  );
  await page.goto(`${APP}/?views=${views}`);
  await expect(page.locator(".bundle-fixture")).toHaveCount(views + 1);

  return () => received;
}

async function report(page: Page): Promise<Report> {
  await page.getByRole("button", { name: "Report" }).click();
  const output = page.getByText(/^REPORT \{/);
  await expect(output).toBeVisible();

  const traffic: Report = JSON.parse((await output.innerText()).slice("REPORT ".length));

  return traffic;
}

function fixture(page: Page, label: string) {
  return page.locator(`.bundle-fixture[data-label="${label}"]`);
}

function token(page: Page, label: string) {
  return fixture(page, label).getAttribute("data-token");
}

test("8 marimo views transfer the modules of one", async ({ browser }, info) => {
  const measure = async (views: number) => {
    const page = await browser.newPage();
    const received = await openApp(page, views);
    const traffic = await report(page);
    const websocketBytes = received();
    await page.close();
    expect(new Set(traffic.states)).toEqual(new Set(["ready"]));

    return { ...traffic, websocketBytes };
  };

  const [one, eight] = await Promise.all([measure(1), measure(8)]);
  const requests = [...eight.first.requests, ...eight.others.requests].sort();
  expect(requests).toEqual(one.first.requests);
  expect(requests).toHaveLength(2);
  expect(eight.first.bytes + eight.others.bytes).toBe(one.first.bytes);
  // Seven more models add their own state and no module source.
  expect(eight.websocketBytes - one.websocketBytes).toBeLessThan(one.first.bytes / 2);
  await info.attach("startup-metrics", {
    body: JSON.stringify({ 1: one, 8: eight }, null, 2),
    contentType: "application/json",
  });
});

test("marimo models share one graph across a cell that runs again", async ({ page }) => {
  const errors: Array<Error> = [];
  page.on("pageerror", (error) => errors.push(error));
  await page.goto(`${APP}/?views=3&staged`);
  await expect(fixture(page, "first-0")).toBeVisible();
  const shared = await token(page, "first-0");
  await page.getByRole("button", { name: "Open others" }).click();
  await expect(page.locator(".bundle-fixture")).toHaveCount(4);
  expect(await token(page, "other-1")).toBe(shared);
  expect(await token(page, "second-build")).not.toBe(shared);

  await page.getByRole("button", { name: "Replace first" }).click();
  await expect(fixture(page, "first-1")).toBeVisible();
  await expect(fixture(page, "first-0")).toHaveCount(0);
  expect(await token(page, "first-1")).toBe(shared);

  await fixture(page, "other-0").getByRole("button").click();
  await expect(fixture(page, "other-0").getByText("shared identity: true")).toBeVisible();
  const traffic = await report(page);
  // The first model loaded the app and is gone. Only the lazy chunk was missing.
  expect(traffic.first.requests.length + traffic.others.requests.length).toBe(1);
  expect(errors).toEqual([]);
});

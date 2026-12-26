import { expect, test, type Worker } from "@playwright/test";
import { createEmptySnapshot, type Task } from "../../../packages/domain/src";

// The worker keeps the real clock and drops retired IDs after 48 hours, so a
// hard-coded date would make these checks fail two days later.
const now = `${new Date().toISOString().slice(0, 10)}T08:00:00.000Z`;
const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const unknown = "33333333-3333-4333-8333-333333333333";

// Dispatch to the installed worker with all app windows closed. Intercept only
// the OS display call. No subscription, external Push or notification permission.
async function receive(worker: Worker, id: string, path = "/today") {
  return worker.evaluate(async ({ id, path }) => {
    const registration = (self as unknown as { registration: ServiceWorkerRegistration }).registration;
    const calls: NotificationOptions[] = [];
    const original = registration.showNotification;
    registration.showNotification = async (_, options) => { calls.push(options!); };
    const payload = { type: "review_due", reminderId: id, url: path + "?reminder=" + id, groupId: "0123456789abcdef" };
    const event = new Event("push");
    const pending: Promise<unknown>[] = [];
    Object.defineProperties(event, {
      data: { value: { text: () => JSON.stringify(payload) } },
      waitUntil: { value: (p: Promise<unknown>) => pending.push(p) },
    });
    try {
      self.dispatchEvent(event);
      await Promise.all(pending);
      if (calls.length !== 1) throw new Error("Expected one notification");
      return calls[0]!;
    } finally {
      registration.showNotification = original;
    }
  }, { id, path });
}

test.use({ serviceWorkers: "allow", permissions: [], timezoneId: "Asia/Tokyo" });

test("F-014 F-015 an offline inbox cancellation stays quiet and retries after early reconnect without muting memos", async ({ page, context }) => {
  const state = createEmptySnapshot({ appVersion: "test", now, localDeviceId: "fixture", timeZone: "Asia/Tokyo" });
  state.settings.onboardingCompletedAt = now;
  state.settings.notificationEnabled = true;
  state.settings.inboxReminderFrequency = "none";
  state.device = { ...state.device, pushDeviceId: unknown, pushDeviceSecret: "fixture", pushSubscriptionStatus: "granted" };
  state.captures.push({ id: "local-item", body: "検証用メモ", classification: "unclassified", createdAt: now, updatedAt: now });
  state.reminderMap.push({ scope: "inbox", reminderId: first, kind: "capture_initial", taskRevision: 0, createdAt: now });
  const deletes: string[] = [];
  await context.route("https://api.atoqueue.sikumilab.com/**", route => {
    const req = route.request();
    const reminderId = new URL(req.url()).pathname.split("/").at(-1);
    if (req.method() === "DELETE") {
      deletes.push(reminderId!);
      if (deletes.length === 1) return route.abort("internetdisconnected");
    }
    if (req.method() === "PUT") {
      const body = req.postDataJSON();
      return route.fulfill({ status: 200, json: { reminderId, status: "pending", scheduledAt: body.scheduledAt, repeatCadence: body.repeatCadence ?? null, updatedAt: now } });
    }
    return route.fulfill({ status: 204 });
  });
  await page.clock.install({ time: new Date(now) });
  await page.addInitScript(value => {
    localStorage.setItem("atoqueue:data:v1", JSON.stringify(value));
    localStorage.setItem("atoqueue:install-prompt-seen:v1", "seen");
  }, state);
  await page.goto("/inbox");
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await page.getByRole("button", { name: "メモ", exact: true }).click();
  const load = () => page.evaluate(() => JSON.parse(localStorage.getItem("atoqueue:data:v1")!));
  await expect.poll(async () => (await load()).notificationOutbox).toMatchObject([
    { reminderId: first, operation: "cancel", attemptCount: 1 },
  ]);
  const memo = (await load()).reminderMap.find((entry: {scope?: string}) => entry.scope === "memo");
  expect(memo).toBeDefined();
  await page.clock.fastForward(30_000);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  expect((await receive(worker, first, "/inbox")).silent).toBe(true);
  expect((await receive(worker, memo.reminderId, "/inbox")).silent).not.toBe(true);
  expect(deletes).toEqual([first]);
  await page.clock.fastForward(31_000);
  await expect.poll(async () => (await load()).notificationOutbox).toEqual([]);
  expect(deletes).toEqual([first, first]);
  await page.getByRole("tab", { name: /メモ/ }).click();
  await page.getByRole("button", { name: "不要", exact: true }).click();
  await expect.poll(() => deletes).toContain(memo.reminderId);
  await expect.poll(async () => (await load()).notificationOutbox).toEqual([]);
  await page.close();
  expect((await receive(worker, first, "/inbox")).silent).toBe(true);
  expect((await receive(worker, memo.reminderId, "/inbox")).silent).toBe(true);
});

test("F-014 F-015 a completed task stays quiet after cancellation and closing the app, even with another live reminder in the same group", async ({ page, context }) => {
  const snapshot = createEmptySnapshot({ appVersion: "test", now, localDeviceId: "local", timeZone: "Asia/Tokyo" });
  snapshot.settings.onboardingCompletedAt = now;
  snapshot.settings.notificationEnabled = true;
  snapshot.device = { ...snapshot.device, pushDeviceId: unknown, pushDeviceSecret: "fixture", pushSubscriptionStatus: "granted" };
  for (const id of [first, second]) {
    const task: Task = {
      id: "task-" + id, sourceCaptureId: "capture-" + id, title: "架空の予定 " + id[0], status: "active", dueMode: "none",
      nextReviewAt: now, undecidedCount: 0, dismissCount: 0, postponeCount: 0, createdAt: now, updatedAt: now, revision: 1,
    };
    snapshot.tasks.push(task);
    snapshot.captures.push({ id: task.sourceCaptureId, linkedTaskId: task.id, body: task.title, classification: "task", createdAt: now, updatedAt: now });
    snapshot.reminderMap.push({ taskId: task.id, reminderId: id, kind: "review", taskRevision: 1, createdAt: now });
  }
  const requests: string[] = [];
  await context.route("https://api.atoqueue.sikumilab.com/**", route => {
    const request = route.request();
    if (request.method() !== "OPTIONS") requests.push(request.method() + " " + new URL(request.url()).pathname);
    return route.fulfill({ status: 204 });
  });
  await page.clock.setFixedTime(new Date(now));
  await page.addInitScript(value => {
    if (!localStorage.getItem("atoqueue:data:v1")) localStorage.setItem("atoqueue:data:v1", JSON.stringify(value));
    localStorage.setItem("atoqueue:install-prompt-seen:v1", "seen");
  }, snapshot);
  await page.goto("/today?reminder=" + first);
  await expect(page.getByText("架空の予定 1", { exact: true })).toBeVisible();
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await page.getByRole("button", { name: "完了", exact: true }).click();
  await expect.poll(() => requests).toContain("DELETE /v1/reminders/" + first);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("atoqueue:data:v1")!).notificationOutbox.length)).toBe(0);
  await page.close();
  const live = await receive(worker, second);
  const stale = await receive(worker, first);
  expect(live).toMatchObject({ body: "確認したい項目があります", vibrate: [200, 100, 200] });
  expect(stale).toMatchObject({ silent: true, body: "この通知の対象は現在ありません。", data: { inactive: true } });
  expect(stale).not.toHaveProperty("vibrate");
  expect(stale.tag).not.toBe(live.tag);
  expect(JSON.stringify([stale, live])).not.toContain("架空の予定");
  expect((await receive(worker, unknown)).silent).not.toBe(true);
  expect(requests).toEqual(["DELETE /v1/reminders/" + first]);
  const reopened = await context.newPage();
  await reopened.goto("/today?reminder=" + first);
  await expect(reopened.getByText("この端末では通知の対象を確認できません。")).toBeVisible();
  await expect(reopened.getByText("架空の予定 2")).toHaveCount(0);
  await reopened.getByRole("button", { name: "今日の確認を開く" }).click();
  await expect(reopened.getByText("架空の予定 2", { exact: true })).toBeVisible();
});

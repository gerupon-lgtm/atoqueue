import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptySnapshot, type AppRepository, type AppSnapshot } from "../../../../packages/domain/src";
import { NotificationApiError } from "../infrastructure/notifications/notification-api";
import { createNotificationSyncService } from "./notification-sync-service";

const now = "2026-12-13T03:00:00.000Z";
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
afterEach(() => vi.useRealTimers());
async function settle(): Promise<void> { for (let index = 0; index < 40; index++) await Promise.resolve(); }
function target() {
  return Object.assign(new EventTarget(), { document: Object.assign(new EventTarget(), { visibilityState: "visible" }) }) as unknown as Window;
}
function memory(value: AppSnapshot) {
  let snapshot = structuredClone(value);
  const listeners = new Set<() => void>();
  const repository: AppRepository = {
    load: async () => structuredClone(snapshot),
    save: async next => { snapshot = structuredClone(next); for (const listener of listeners) listener(); },
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    loadDraft: async () => "", saveDraft: async () => undefined, clearDraft: async () => undefined,
  };
  return repository;
}
function pending(): AppSnapshot {
  const snapshot = createEmptySnapshot({ appVersion: "test", localDeviceId: "local", timeZone: "Asia/Tokyo", now });
  snapshot.device.pushDeviceId = "synthetic-device";
  snapshot.device.pushDeviceSecret = "synthetic-secret";
  snapshot.tasks = [{ id: "task", sourceCaptureId: "capture", title: "検証専用", status: "active", dueMode: "none", nextReviewAt: now, undecidedCount: 0, dismissCount: 0, postponeCount: 0, createdAt: now, updatedAt: now, revision: 1 }];
  snapshot.reminderMap = [{ reminderId: "reminder", taskId: "task", kind: "review", taskRevision: 1, createdAt: now }];
  snapshot.notificationOutbox = [{ id: "operation", operation: "upsert", reminderId: "reminder", notificationType: "task_review", scheduledAt: now, taskRevision: 1, attemptCount: 0, nextAttemptAt: now, createdAt: now }];
  return snapshot;
}

describe("notification sync lifecycle and retry", () => {
  it("serializes startup, manual save and restore attempts through one delivery lock", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let active = 0, maximum = 0;
    const flush = vi.fn(async () => {
      active++; maximum = Math.max(maximum, active);
      if (flush.mock.calls.length === 1) await gate;
      active--;
    });
    const deliveryLock = { run<T>(operation: () => Promise<T>): Promise<T> { return operation(); } };
    const service = createNotificationSyncService({ repository: memory(pending()), api: { upsert: async () => {}, cancel: async () => {} }, flush, deliveryLock });
    const manual = service.flush(), restore = service.flushAfterRestore(), stop = service.start(target());
    await settle(); expect(flush).toHaveBeenCalledTimes(1);
    release(); await Promise.all([manual, restore]); await settle();
    expect(flush).toHaveBeenCalledTimes(3); expect(maximum).toBe(1); stop();
  });

  it("repairs missing inbox reservations before startup transport", async () => {
    const snapshot = pending(); snapshot.settings.notificationEnabled = true;
    snapshot.tasks = []; snapshot.reminderMap = []; snapshot.notificationOutbox = [];
    snapshot.captures = [{ id: "capture", body: "検証専用", classification: "unclassified", createdAt: now, updatedAt: now }];
    const repository = memory(snapshot);
    const flush = vi.fn(async () => { expect((await repository.load()).reminderMap.some(item => item.scope === "inbox")).toBe(true); });
    const stop = createNotificationSyncService({ repository, api: { upsert: async () => {}, cancel: async () => {} }, flush }).start(target());
    await settle(); expect(flush).toHaveBeenCalledTimes(1); stop();
  });

  it.each([{ status: 503, retryAfter: undefined, delay: 60_000 }, { status: 429, retryAfter: 120, delay: 120_000 }])("retries $status while open and every wake path still respects nextAttemptAt", async ({ status, retryAfter, delay }) => {
    const repository = memory(pending());
    const upsert = vi.fn().mockRejectedValueOnce(new NotificationApiError(status, retryAfter)).mockResolvedValue(undefined);
    const windowTarget = target(), service = createNotificationSyncService({ repository, api: { upsert, cancel: async () => {} } });
    const stop = service.start(windowTarget);
    await settle(); expect(upsert).toHaveBeenCalledTimes(1);
    for (const event of ["online", "pageshow"]) windowTarget.dispatchEvent(new Event(event));
    windowTarget.document.dispatchEvent(new Event("visibilitychange")); await service.flush();
    expect(upsert).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(delay - 1); expect(upsert).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(upsert).toHaveBeenCalledTimes(2);
    expect((await repository.load()).notificationOutbox).toEqual([]); expect(vi.getTimerCount()).toBe(0); stop();
  });

  it("ignores hidden transitions and removes hooks, subscription and timer on stop", async () => {
    const repository = memory(pending()), windowTarget = target(), flush = vi.fn(async () => {});
    const stop = createNotificationSyncService({ repository, api: { upsert: async () => {}, cancel: async () => {} }, flush }).start(windowTarget);
    await settle();
    Object.assign(windowTarget.document, { visibilityState: "hidden" }); windowTarget.document.dispatchEvent(new Event("visibilitychange")); await settle();
    expect(flush).toHaveBeenCalledTimes(1);
    Object.assign(windowTarget.document, { visibilityState: "visible" }); windowTarget.document.dispatchEvent(new Event("visibilitychange")); await settle();
    expect(flush).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(1); stop();
    for (const event of ["online", "pageshow"]) windowTarget.dispatchEvent(new Event(event));
    windowTarget.document.dispatchEvent(new Event("visibilitychange")); await repository.save(pending()); await vi.advanceTimersByTimeAsync(120_000);
    expect(flush).toHaveBeenCalledTimes(2); expect(vi.getTimerCount()).toBe(0);
  });

  it("does not poll without credentials and resumes after another committed save supplies them", async () => {
    const snapshot = pending(); delete snapshot.device.pushDeviceSecret;
    const repository = memory(snapshot), upsert = vi.fn(async () => {});
    const stop = createNotificationSyncService({ repository, api: { upsert, cancel: async () => {} } }).start(target());
    await settle(); await vi.advanceTimersByTimeAsync(120_000);
    expect(upsert).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    await repository.save(pending()); await settle(); await vi.advanceTimersByTimeAsync(0);
    expect(upsert).toHaveBeenCalledTimes(1); stop();
  });

  it("persists backoff for repeated idempotency conflicts instead of a timer hot loop", async () => {
    const repository = memory(pending()), windowTarget = target();
    const upsert = vi.fn(async () => { throw new NotificationApiError(409, undefined, "IDEMPOTENCY_CONFLICT"); });
    const stop = createNotificationSyncService({ repository, api: { upsert, cancel: async () => {} } }).start(windowTarget);
    await settle();
    expect((await repository.load()).notificationOutbox[0]).toMatchObject({ attemptCount: 1, nextAttemptAt: "2026-12-13T03:01:00.000Z" });
    windowTarget.dispatchEvent(new Event("online")); await settle(); await vi.advanceTimersByTimeAsync(60_000);
    expect(upsert).toHaveBeenCalledTimes(2);
    expect((await repository.load()).notificationOutbox[0]).toMatchObject({ attemptCount: 2, nextAttemptAt: "2026-12-13T03:03:00.000Z" });
    await vi.advanceTimersByTimeAsync(119_999); expect(upsert).toHaveBeenCalledTimes(2); stop();
  });

  it("takes the shared cross-tab delivery lock before reading and sending the queue", async () => {
    const repository = memory(pending());
    let unlock!: () => void;
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    let chain = Promise.resolve();
    const deliveryLock = { run<T>(operation: () => Promise<T>): Promise<T> {
      const result = chain.then(operation); chain = result.then(() => undefined, () => undefined); return result;
    } };
    const upsert = vi.fn(async () => { await gate; }), api = { upsert, cancel: async () => {} };
    const first = createNotificationSyncService({ repository, api, deliveryLock }).flush();
    const second = createNotificationSyncService({ repository, api, deliveryLock }).flush();
    await settle(); expect(upsert).toHaveBeenCalledTimes(1); unlock(); await Promise.all([first, second]);
    expect(upsert).toHaveBeenCalledTimes(1);
  });
});

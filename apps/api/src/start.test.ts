import { describe, expect, it, vi } from "vitest";
import { InMemoryReminderRepository } from "./reminders/reminder-repository.js";
import { ReminderDispatcher } from "./scheduler/reminder-dispatcher.js";
import { API_VERSION, installReminderPoll, startServer } from "./start.js";

it("publishes the release version used by the production entrypoint", () => {
  expect(API_VERSION).toBe("mvp-1.39.0");
});

describe("reminder polling", () => {
  it("dispatches every five minutes, unrefs its timer, and shuts it down", async () => {
    const dispatchDue = vi.fn(async () => undefined);
    const unref = vi.fn();
    const timer = { unref } as unknown as NodeJS.Timeout;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockReturnValue(timer);
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const stop = installReminderPoll({
      recoverStaleClaims: async () => undefined,
      dispatchDue,
    });
    expect(setIntervalSpy).toHaveBeenCalledWith(
      expect.any(Function),
      5 * 60_000,
    );
    expect(unref).toHaveBeenCalledOnce();
    const callback = setIntervalSpy.mock.calls[0]?.[0] as () => void;
    callback();
    await vi.waitFor(() => expect(dispatchDue).toHaveBeenCalledOnce());
    stop();
    expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });
});

it("F-014 delivers a reservation left in flight by a quick restart", async () => {
  vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00.000Z") });
  const repository = new InMemoryReminderRepository();
  repository.seedDevice({
    deviceId: "device",
    status: "active",
    subscription: {
      endpoint: "https://push.example/x",
      p256dh: "p",
      auth: "a",
    },
  });
  repository.seed({
    id: "reminder",
    deviceId: "device",
    scheduledAt: "2026-01-01T00:00:00.000Z",
    notificationType: "task_review",
    status: "pending",
    attemptCount: 0,
    claimedAt: null,
  });
  // The previous process stopped after claiming and before recording a result.
  await repository.claimDue("2026-01-01T00:00:00.000Z", 100);
  vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"));
  const send = vi.fn(async () => ({ statusCode: 201 }));
  const api = await startServer({
    app: { listen: async () => undefined, close: async () => undefined },
    pool: { end: async () => undefined },
    dispatcher: new ReminderDispatcher(repository, { send }),
    port: 3030,
  });
  try {
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(send).toHaveBeenCalledOnce();
    expect(repository.get("reminder")?.status).toBe("sent");
  } finally {
    await api.close();
    vi.useRealTimers();
  }
});

describe("notification API startup", () => {
  it("contains interval failures and closes its timer, app, and pool when listen fails", async () => {
    const dispatchDue = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("database unavailable"));
    const recoverStaleClaims = vi.fn(async () => undefined);
    const closeApp = vi.fn(async () => undefined);
    const endPool = vi.fn(async () => undefined);
    const timer = { unref: vi.fn() } as unknown as NodeJS.Timeout;
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockReturnValue(timer);
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const reportFailure = vi.fn();
    await expect(
      startServer({
        app: {
          listen: async () => {
            throw new Error("listen failed");
          },
          close: closeApp,
        },
        pool: { end: endPool },
        dispatcher: { recoverStaleClaims, dispatchDue },
        port: 3030,
        reportFailure,
      }),
    ).rejects.toThrow("listen failed");
    expect(recoverStaleClaims).toHaveBeenCalledOnce();
    expect(dispatchDue).toHaveBeenCalledOnce();
    expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
    expect(closeApp).toHaveBeenCalledOnce();
    expect(endPool).toHaveBeenCalledOnce();
    const callback = setIntervalSpy.mock.calls[0]?.[0] as () => void;
    callback();
    await vi.waitFor(() =>
      expect(reportFailure).toHaveBeenCalledWith(expect.any(Error)),
    );
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });
});

it("F-022 keeps reminders and schedules from holding each other up", async () => {
  vi.useFakeTimers();
  const schedules = {
    recoverStaleClaims: vi.fn(async () => undefined),
    dispatchDue: vi.fn(async () => {
      throw new Error("schedule store unavailable");
    }),
  };
  const reminders = {
    recoverStaleClaims: vi.fn(async () => undefined),
    dispatchDue: vi.fn(async () => undefined),
  };
  const reportFailure = vi.fn();
  const listen = vi.fn(async () => undefined);
  const api = await startServer({
    app: { listen, close: async () => undefined },
    pool: { end: async () => undefined },
    dispatcher: reminders,
    scheduleDispatcher: schedules,
    port: 3030,
    reportFailure,
  });
  try {
    expect(listen).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(reminders.dispatchDue).toHaveBeenCalledTimes(2);
    expect(schedules.dispatchDue).toHaveBeenCalledTimes(2);
    expect(reportFailure).toHaveBeenCalledTimes(2);
    await api.close();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(schedules.dispatchDue).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

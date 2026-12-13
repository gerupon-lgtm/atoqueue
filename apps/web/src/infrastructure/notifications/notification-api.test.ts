import { describe, expect, it, vi } from "vitest";
import { NotificationApi, NotificationApiError } from "./notification-api";

const subscription = {
  endpoint: "https://push.example.test/subscription",
  expirationTime: null,
  keys: { p256dh: "public-key", auth: "auth-key" },
};
const credentials = {
  deviceId: "11111111-1111-4111-8111-111111111111",
  deviceSecret: "device-secret",
};

describe("NotificationApi", () => {
  it.each(["upsert", "cancel"] as const)("aborts an unresponsive reminder %s transport after 15 seconds", async operation => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const fetcher = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        signal = init?.signal ?? undefined;
        signal?.addEventListener("abort", () => reject(signal!.reason), { once: true });
      }));
      const api = new NotificationApi("https://api.example.test", fetcher);
      const item = { id: "outbox", operation: operation === "upsert" ? "upsert" as const : "cancel" as const, reminderId: "22222222-2222-4222-8222-222222222222", scheduledAt: "2026-12-13T03:00:00.000Z", notificationType: "task_review" as const, taskRevision: 1, attemptCount: 0, nextAttemptAt: "2026-12-13T03:00:00.000Z", createdAt: "2026-12-13T03:00:00.000Z" };
      const result = api[operation](item, credentials).then(() => undefined, error => error);
      expect(signal).toBeDefined();
      await vi.advanceTimersByTimeAsync(14_999); expect(signal!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1); expect(signal!.aborted).toBe(true);
      expect(await result).toMatchObject({ name: "TimeoutError" });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("keeps the reminder deadline active until the response body finishes", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return { ok: true, status: 201, json: () => new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal!.reason), { once: true });
        }) } as Response;
      });
      const api = new NotificationApi("https://api.example.test", fetcher);
      const result = api.upsert({ id: "outbox", operation: "upsert", reminderId: "22222222-2222-4222-8222-222222222222", scheduledAt: "2026-12-13T03:00:00.000Z", notificationType: "task_review", taskRevision: 1, attemptCount: 0, nextAttemptAt: "2026-12-13T03:00:00.000Z", createdAt: "2026-12-13T03:00:00.000Z" }, credentials).then(() => undefined, error => error);
      expect(signal).toBeDefined();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(signal!.aborted).toBe(true);
      expect(await result).toMatchObject({ name: "TimeoutError" });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("sends an upsert made only from an outbox item and device credentials", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      jsonResponse(201, {
        reminderId: "22222222-2222-4222-8222-222222222222",
        status: "pending",
        scheduledAt: "2026-08-04T09:00:00.000Z",
        repeatCadence: null,
        updatedAt: "2026-08-04T08:00:00.000Z",
      }),
    );
    const api = new NotificationApi("https://api.example.test", fetcher);

    await api.upsert(
      {
        id: "outbox",
        operation: "upsert",
        reminderId: "22222222-2222-4222-8222-222222222222",
        scheduledAt: "2026-08-04T09:00:00.000Z",
        notificationType: "task_review",
        taskRevision: 3,
        attemptCount: 0,
        nextAttemptAt: "2026-08-04T08:00:00.000Z",
        createdAt: "2026-08-04T08:00:00.000Z",
      },
      credentials,
    );

    expect(fetcher).toHaveBeenCalledWith(
      "https://api.example.test/v1/reminders/22222222-2222-4222-8222-222222222222",
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({
          Authorization: "Bearer device-secret",
        }),
        body: JSON.stringify({
          deviceId: credentials.deviceId,
          scheduledAt: "2026-08-04T09:00:00.000Z",
          notificationType: "task_review",
        }),
      }),
    );
    expect(fetcher.mock.calls[0][1].body).not.toContain("task title");
  });

  it("sends only the approved cadence field for a repeating anonymous reminder", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      jsonResponse(201, {
        reminderId: "22222222-2222-4222-8222-222222222222",
        status: "pending",
        scheduledAt: "2026-08-04T09:00:00.000Z",
        repeatCadence: "weekly",
        updatedAt: "2026-08-04T08:00:00.000Z",
      }),
    );
    const api = new NotificationApi("https://api.example.test", fetcher);

    await api.upsert(
      {
        id: "outbox",
        operation: "upsert",
        reminderId: "22222222-2222-4222-8222-222222222222",
        scheduledAt: "2026-08-04T09:00:00.000Z",
        notificationType: "inbox_review",
        repeatCadence: "weekly",
        taskRevision: 0,
        attemptCount: 0,
        nextAttemptAt: "2026-08-04T08:00:00.000Z",
        createdAt: "2026-08-04T08:00:00.000Z",
      },
      credentials,
    );

    expect(JSON.parse(fetcher.mock.calls[0][1].body as string)).toEqual({
      deviceId: credentials.deviceId,
      scheduledAt: "2026-08-04T09:00:00.000Z",
      notificationType: "inbox_review",
      repeatCadence: "weekly",
    });
  });

  it("reports retry metadata for a rate-limited request", async () => {
    const api = new NotificationApi(
      "https://api.example.test",
      vi
        .fn()
        .mockResolvedValue(
          new Response("", { status: 429, headers: { "Retry-After": "90" } }),
        ),
    );
    await expect(
      api.cancel(
        {
          id: "outbox",
          operation: "cancel",
          reminderId: "22222222-2222-4222-8222-222222222222",
          taskRevision: 3,
          attemptCount: 0,
          nextAttemptAt: "2026-08-04T08:00:00.000Z",
          createdAt: "2026-08-04T08:00:00.000Z",
        },
        credentials,
      ),
    ).rejects.toMatchObject({
      status: 429,
      retryAfterSeconds: 90,
    } satisfies Partial<NotificationApiError>);
  });

  it("retains the API error code needed for Outbox recovery decisions", async () => {
    const api = new NotificationApi(
      "https://api.example.test",
      vi.fn().mockResolvedValue(
        jsonResponse(404, {
          error: {
            code: "DEVICE_NOT_FOUND",
            message: "Device not found.",
            requestId: "request-1",
          },
        }),
      ),
    );

    await expect(
      api.cancel(
        {
          id: "outbox",
          operation: "cancel",
          reminderId: "22222222-2222-4222-8222-222222222222",
          taskRevision: 3,
          attemptCount: 0,
          nextAttemptAt: "2026-08-04T08:00:00.000Z",
          createdAt: "2026-08-04T08:00:00.000Z",
        },
        credentials,
      ),
    ).rejects.toMatchObject({
      status: 404,
      code: "DEVICE_NOT_FOUND",
    } satisfies Partial<NotificationApiError>);
  });

  it("registers once then updates an existing device subscription", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(201, {
          deviceId: credentials.deviceId,
          deviceSecret: credentials.deviceSecret,
          createdAt: "2026-08-04T08:00:00.000Z",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          deviceId: credentials.deviceId,
          status: "active",
          updatedAt: "2026-08-04T08:00:00.000Z",
        }),
      );
    const api = new NotificationApi("https://api.example.test", fetcher);

    await api.register(subscription);
    await api.updateSubscription(subscription, credentials, "update-1");

    expect(fetcher.mock.calls.every(([, init]) => (init as RequestInit).signal === undefined)).toBe(true);

    expect(
      fetcher.mock.calls.map(([url, init]) => [
        url,
        (init as RequestInit).method,
      ]),
    ).toEqual([
      ["https://api.example.test/v1/devices", "POST"],
      [
        `https://api.example.test/v1/devices/${credentials.deviceId}/subscription`,
        "PUT",
      ],
    ]);
  });

  it("deactivates a device with only its anonymous credentials and an idempotency key", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const api = new NotificationApi("https://api.example.test", fetcher);

    await api.deactivate(credentials, "remove-device-key");

    expect(fetcher).toHaveBeenCalledWith(
      `https://api.example.test/v1/devices/${credentials.deviceId}`,
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({
          Authorization: "Bearer device-secret",
          "Idempotency-Key": "remove-device-key",
        }),
      }),
    );
  });

  it("calls the browser fetch function with its global receiver when no fetcher is injected", async () => {
    const browserFetch = vi.fn(function (this: unknown) {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(jsonResponse(200, { publicKey: "public-key" }));
    });
    vi.stubGlobal("fetch", browserFetch);

    try {
      await expect(
        new NotificationApi("https://api.example.test").publicKey(),
      ).resolves.toBe("public-key");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

function jsonResponse(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

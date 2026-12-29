import { createECDH, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ApplicationRegistry } from "../applications/registry.js";
import { InMemoryReminderRepository } from "../reminders/reminder-repository.js";
import type { PushClient } from "../push/push-client.js";
import { ReminderDispatcher } from "./reminder-dispatcher.js";

const now = "2026-08-06T09:00:00.000Z";
const subscription = { endpoint: "https://push.example/original", p256dh: "old-p256dh", auth: "old-auth" };
const replacement = { endpoint: "https://push.example/replacement", p256dh: "new-p256dh", auth: "new-auth" };
const ec = createECDH("prime256v1");
ec.generateKeys();
const applications = new ApplicationRegistry([{
  appId: "sample",
  origins: ["https://sample.example"],
  vapidPublicKey: ec.getPublicKey().toString("base64url"),
  vapidPrivateKey: Buffer.from(ec.getPrivateKey().toString("hex").padStart(64, "0"), "hex").toString("base64url"),
  vapidSubject: "mailto:test@example.com",
  notificationKeys: ["review_due"],
  routeKeys: ["review"],
}]);

function setup(protocolVersion: 1 | 2) {
  const repository = new InMemoryReminderRepository();
  const deviceId = randomUUID();
  const appId = protocolVersion === 1 ? "atoqueue" : "sample";
  const device = { deviceId, status: "active" as const, subscription, appId, protocolVersion };
  const id = randomUUID();
  const job = {
    id, deviceId, scheduledAt: now,
    notificationType: protocolVersion === 1 ? "task_review" : "review_due",
    ...(protocolVersion === 2 ? { routeKey: "review" } : {}),
    repeatCadence: "weekly" as const,
    status: "pending" as const, attemptCount: 0, claimedAt: null,
  };
  repository.seedDevice(device);
  repository.seed(job);
  return { repository, id, device, job };
}

describe.each([1, 2] as const)("F-019 pre-send validation, protocol %i", (protocol) => {
  it.each(["cancel", "replacement", "stale-claim", "same-time-replacement", "disabled", "other-app", "other-protocol"] as const)(
    "does not deliver a claim invalidated by %s after it was selected",
    async (change) => {
      const { repository, id, device } = setup(protocol);
      const claim = repository.claimDue.bind(repository);
      repository.claimDue = async (...args) => {
        const selected = await claim(...args);
        if (change === "cancel") await repository.cancel(device.deviceId, id, now);
        if (change === "replacement" || change === "same-time-replacement") {
          await repository.upsert({
            ...repository.get(id)!, idempotencyKey: "replacement-operation", now,
            scheduledAt: change === "replacement" ? "2026-08-07T09:00:00.000Z" : now,
          });
          if (change === "same-time-replacement") await claim(now, 1);
        }
        if (change === "stale-claim") {
          await repository.recoverStaleClaims("2026-08-06T09:00:01.000Z", "2026-08-06T09:20:00.000Z");
          await claim("2026-08-06T09:20:00.000Z", 1);
        }
        if (change === "disabled") repository.seedDevice({ ...device, status: "disabled" });
        if (change === "other-app") repository.seedDevice({ ...device, appId: "other" });
        if (change === "other-protocol") repository.seedDevice({ ...device, protocolVersion: protocol === 1 ? 2 : 1 });
        return selected;
      };
      const sends: unknown[] = [];
      await new ReminderDispatcher(repository, { send: async (value) => { sends.push(value); return { statusCode: 201 }; } }, () => new Date(now), 0, applications).dispatchDue();
      expect(sends).toEqual([]);
      expect(repository.get(id)?.sentAt).toBeNull();
      if (change === "cancel") expect(repository.get(id)?.status).toBe("cancelled");
      if (change === "replacement") expect(repository.get(id)).toMatchObject({ status: "pending", scheduledAt: "2026-08-07T09:00:00.000Z" });
      if (change === "same-time-replacement") expect(repository.get(id)).toMatchObject({ status: "claimed", idempotencyKey: "replacement-operation" });
      if (change === "stale-claim") expect(repository.get(id)).toMatchObject({ status: "claimed", claimedAt: "2026-08-06T09:20:00.000Z" });
    },
  );

  it("uses the current subscription when it changes after selection", async () => {
    const { repository, device } = setup(protocol);
    const claim = repository.claimDue.bind(repository);
    repository.claimDue = async (...args) => {
      const selected = await claim(...args);
      repository.seedDevice({ ...device, subscription: replacement });
      return selected;
    };
    const sends: Parameters<PushClient["send"]>[0][] = [];
    await new ReminderDispatcher(repository, { send: async (value) => { sends.push(value); return { statusCode: 201 }; } }, () => new Date(now), 0, applications).dispatchDue();
    expect(sends).toHaveLength(1);
    expect(sends[0]?.subscription).toEqual(replacement);
    expect(sends[0]?.appId).toBe(protocol === 2 ? "sample" : undefined);
    expect(sends[0]?.payload).not.toHaveProperty("subscription");
  });

  it("does not disable a replacement subscription after an old in-flight send returns 410", async () => {
    const { repository, device, id } = setup(protocol);
    const firstSends: Parameters<PushClient["send"]>[0][] = [];
    await new ReminderDispatcher(repository, { send: async (value) => {
      firstSends.push(value);
      repository.seedDevice({ ...device, subscription: replacement });
      return { statusCode: 410 };
    } }, () => new Date(now), 0, applications).dispatchDue();
    expect(firstSends[0]?.subscription).toEqual(subscription);
    expect(repository.device(device.deviceId)).toMatchObject({ status: "active", subscription: replacement });
    expect(repository.get(id)).toMatchObject({ status: "pending", attemptCount: 1, scheduledAt: "2026-08-06T09:05:00.000Z" });
    const retried: Parameters<PushClient["send"]>[0][] = [];
    await new ReminderDispatcher(repository, { send: async (value) => { retried.push(value); return { statusCode: 201 }; } }, () => new Date("2026-08-06T09:05:00.000Z"), 0, applications).dispatchDue();
    expect(retried).toHaveLength(1);
    expect(retried[0]?.subscription).toEqual(replacement);
    expect(repository.get(id)).toMatchObject({ status: "pending", scheduledAt: "2026-08-13T09:00:00.000Z" });
  });

  it("does not let an old in-flight 410 disable a same-time replacement claim with a different operation key", async () => {
    const { repository, device, id } = setup(protocol);
    const replacementKey = "new-operation-while-sending";
    const sends: Parameters<PushClient["send"]>[0][] = [];
    await new ReminderDispatcher(repository, { send: async (value) => {
      sends.push(value);
      await repository.upsert({ ...repository.get(id)!, now, idempotencyKey: replacementKey });
      await repository.claimDue(now, 1);
      return { statusCode: 410 };
    } }, () => new Date(now), 0, applications).dispatchDue();
    expect(sends).toHaveLength(1);
    expect(repository.device(device.deviceId)?.status).toBe("active");
    expect(repository.get(id)).toMatchObject({ status: "claimed", claimedAt: now, idempotencyKey: replacementKey, attemptCount: 0, sentAt: null });
  });

  it("still delivers another active member of a group when its sibling was cancelled after selection", async () => {
    const { repository, device, id, job } = setup(protocol);
    const siblingId = randomUUID();
    repository.seed({ ...job, id: siblingId });
    const claim = repository.claimDue.bind(repository);
    repository.claimDue = async (...args) => {
      const selected = await claim(...args);
      await repository.cancel(device.deviceId, id, now);
      return selected;
    };
    const sends: Parameters<PushClient["send"]>[0][] = [];
    await new ReminderDispatcher(repository, { send: async (value) => { sends.push(value); return { statusCode: 201 }; } }, () => new Date(now), 0, applications).dispatchDue();
    expect(sends).toHaveLength(1);
    expect(sends[0]?.payload.reminderId).toBe(siblingId);
    expect(repository.get(id)?.status).toBe("cancelled");
  });
});

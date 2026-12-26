import { createECDH, randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { ApplicationRegistry } from "../applications/registry.js";
import { PWA_ORIGIN, loadConfig } from "../config.js";
import { InMemoryDeviceRepository } from "../devices/device-repository.js";
import { InMemoryReminderRepository } from "../reminders/reminder-repository.js";
import { ReminderDispatcher } from "../scheduler/reminder-dispatcher.js";
import { buildApp } from "../server.js";

const now = "2026-09-09T00:00:00.000Z";
function keys() {
  const ec = createECDH("prime256v1");
  ec.generateKeys();
  return {
    publicKey: ec.getPublicKey().toString("base64url"),
    privateKey: Buffer.from(
      ec.getPrivateKey().toString("hex").padStart(64, "0"),
      "hex",
    ).toString("base64url"),
  };
}
const config = (appId: string) => {
  const { publicKey, privateKey } = keys();
  return {
    appId,
    origins: [`https://${appId}.example`],
    vapidPublicKey: publicKey,
    vapidPrivateKey: privateKey,
    vapidSubject: "mailto:test@example.com",
    notificationKeys: ["review_due"],
    routeKeys: ["review"],
  };
};
const entries = [config("trial"), config("other")];
const active = () => new ApplicationRegistry(entries);
const paused = () => new ApplicationRegistry(entries, false, ["trial"]);
const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function serve(
  applications: ApplicationRegistry,
  repository = new InMemoryDeviceRepository(),
  reminderRepository = new InMemoryReminderRepository(),
) {
  const app = buildApp({
    version: "test",
    applications,
    v2Enabled: true,
    repository,
    reminderRepository,
    now: () => now,
  });
  apps.push(app);
  const call = (
    appId: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    payload?: object,
    secret?: string,
  ) =>
    app.inject({
      method,
      url: `/v2/apps/${appId}${path}`,
      headers: {
        origin: `https://${appId}.example`,
        "idempotency-key": randomUUID(),
        ...(secret ? { authorization: `Bearer ${secret}` } : {}),
      },
      ...(payload ? { payload } : {}),
    });
  return call;
}
const subscription = {
  endpoint: "https://push.example/trial",
  expirationTime: null,
  keys: { p256dh: "p", auth: "a" },
};

it("F-019 holds new work for a paused app but accepts cancellation and maintenance", async () => {
  const repository = new InMemoryDeviceRepository();
  const reminders = new InMemoryReminderRepository();
  const before = serve(active(), repository, reminders);
  const { deviceId, deviceSecret } = (
    await before("trial", "POST", "/devices", { subscription })
  ).json();
  const reminderId = randomUUID();
  const reservation = {
    deviceId,
    scheduledAt: "2026-09-10T00:00:00.000Z",
    notificationKey: "review_due",
    routeKey: "review",
  };
  expect(
    (
      await before(
        "trial",
        "PUT",
        `/reminders/${reminderId}`,
        reservation,
        deviceSecret,
      )
    ).statusCode,
  ).toBe(201);

  const during = serve(paused(), repository, reminders);
  for (const response of [
    await during("trial", "POST", "/devices", { subscription }),
    await during(
      "trial",
      "PUT",
      `/reminders/${randomUUID()}`,
      reservation,
      deviceSecret,
    ),
  ]) {
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("PUSH_UNAVAILABLE");
    expect(response.headers["retry-after"]).toBe("300");
    expect(response.headers["access-control-allow-origin"]).toBe(
      "https://trial.example",
    );
  }
  expect(
    (
      await during(
        "trial",
        "PUT",
        `/devices/${deviceId}/subscription`,
        { subscription },
        deviceSecret,
      )
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await during(
        "trial",
        "DELETE",
        `/reminders/${reminderId}?deviceId=${deviceId}`,
        undefined,
        deviceSecret,
      )
    ).statusCode,
  ).toBe(204);
  expect(reminders.get(reminderId)?.status).toBe("cancelled");
  expect(
    (await during("other", "POST", "/devices", { subscription })).statusCode,
  ).toBe(201);
});

it("F-019 keeps a paused app's reservations untouched and resumes only live ones", async () => {
  const reminders = new InMemoryReminderRepository();
  const ids = { atoqueue: "", other: "", kept: "", cancelled: "" };
  for (const [name, appId, protocolVersion] of [
    ["atoqueue", "atoqueue", 1],
    ["other", "other", 2],
    ["kept", "trial", 2],
    ["cancelled", "trial", 2],
  ] as const) {
    ids[name] = randomUUID();
    reminders.seedDevice({
      deviceId: name,
      appId,
      protocolVersion,
      status: "active",
      subscription: { endpoint: name, p256dh: "p", auth: "a" },
    });
    reminders.seed({
      id: ids[name],
      deviceId: name,
      scheduledAt: now,
      notificationType: protocolVersion === 1 ? "task_review" : "review_due",
      ...(protocolVersion === 2 ? { routeKey: "review" } : {}),
      status: "pending",
      attemptCount: 0,
      claimedAt: null,
    });
  }
  const sent: string[] = [];
  const dispatch = (applications: ApplicationRegistry) =>
    new ReminderDispatcher(
      reminders,
      {
        send: async ({ subscription: target }) => {
          sent.push(target.endpoint);
          return { statusCode: 201 };
        },
      },
      () => new Date(now),
      300,
      applications,
    ).dispatchDue();

  await dispatch(paused());
  expect(sent.sort()).toEqual(["atoqueue", "other"]);
  expect(reminders.get(ids.kept)).toMatchObject({
    status: "pending",
    attemptCount: 0,
    lastErrorCode: null,
  });
  await reminders.cancel("cancelled", ids.cancelled, now);
  await dispatch(active());
  expect(sent.slice(2)).toEqual(["kept"]);
});

it("F-019 reads paused apps from a setting older releases ignore and rejects typos", () => {
  const vapid = keys();
  const load = (value?: string) =>
    loadConfig({
      DATABASE_URL: "postgres://localhost/test",
      ALLOWED_ORIGIN: PWA_ORIGIN,
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: "mailto:gerupon@gmail.com",
      NOTIFICATION_APPLICATIONS_JSON: JSON.stringify(entries),
      ...(value === undefined ? {} : { NOTIFICATION_PAUSED_APPS: value }),
    }).applications.pausedAppIds();
  expect(load()).toEqual([]);
  expect(load("")).toEqual([]);
  expect(load("trial, other")).toEqual(["trial", "other"]);
  for (const invalid of ["tria1", "atoqueue", "trial,,other"])
    expect(() => load(invalid)).toThrow("Invalid paused application.");
});

it("F-022 enables schedules only for the listed applications", () => {
  const vapid = keys();
  const load = (schedules?: string, pausedApps = "") =>
    loadConfig({
      DATABASE_URL: "postgres://localhost/test",
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: "mailto:gerupon@gmail.com",
      ALLOWED_ORIGIN: PWA_ORIGIN,
      NOTIFICATION_APPLICATIONS_JSON: JSON.stringify(entries),
      NOTIFICATION_PAUSED_APPS: pausedApps,
      ...(schedules === undefined
        ? {}
        : { NOTIFICATION_SCHEDULE_APPS: schedules }),
    }).applications;
  expect(load().schedulesEnabled("trial")).toBe(false);
  expect(load("trial").schedulesEnabled("trial")).toBe(true);
  expect(load("trial").schedulesEnabled("other")).toBe(false);
  expect(load("trial").deliverableScheduleAppIds()).toEqual(["trial"]);
  expect(load("trial", "trial").deliverableScheduleAppIds()).toEqual([]);
  expect(() => load("tria1")).toThrow("Invalid schedule application.");
});

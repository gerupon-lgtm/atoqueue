import { randomUUID } from "node:crypto";
import { PutScheduleRequestSchema } from "@atoqueue/contracts";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import webpush from "web-push";
import { ApplicationRegistry } from "../applications/registry.js";
import { applyInitialMigration } from "../db/migrate.js";
import {
  InMemoryDeviceRepository,
  PgDeviceRepository,
  type DeviceRepository,
} from "../devices/device-repository.js";
import { buildApp } from "../server.js";
import { ScheduleDispatcher } from "./schedule-dispatcher.js";
import {
  MAX_ACTIVE_SCHEDULES,
  InMemoryScheduleRepository,
  PgScheduleRepository,
  type ScheduleRepository,
} from "./schedule-repository.js";

const databaseUrl = process.env.ATOQUEUE_TEST_DATABASE_URL;
const keys = webpush.generateVAPIDKeys();
const entry = (appId: string) => ({
  appId,
  origins: [`https://${appId}.example`],
  vapidPublicKey: keys.publicKey,
  vapidPrivateKey: keys.privateKey,
  vapidSubject: "mailto:test@example.com",
  notificationKeys: ["review_due"],
  routeKeys: ["review"],
});
const entries = [entry("ledger"), entry("other")];
const registry = (pausedApps: string[] = []) =>
  new ApplicationRegistry(entries, false, pausedApps, ["ledger"]);
const at = (day: string, time = "09:00") =>
  Date.parse(`2027-${day}T${time}:00+09:00`);
const jst = (iso: string | null) =>
  iso && new Date(Date.parse(iso) + 9 * 3_600_000).toISOString().slice(5, 16);

const stores: [string, () => Promise<Stores>][] = [
  [
    "memory",
    async () => {
      const devices = new InMemoryDeviceRepository();
      return { devices, schedules: new InMemoryScheduleRepository(devices) };
    },
  ],
];
interface Stores {
  devices: DeviceRepository;
  schedules: ScheduleRepository;
}
let pool: Pool | undefined;
const schema = `schedules_${randomUUID().replaceAll("-", "")}`;
if (databaseUrl) {
  if (!["127.0.0.1", "localhost"].includes(new URL(databaseUrl).hostname))
    throw new Error("Only a local test database is allowed.");
  stores.push([
    "PostgreSQL",
    async () => {
      await pool!.query(
        "TRUNCATE device_subscriptions, notification_schedules CASCADE",
      );
      return {
        devices: new PgDeviceRepository(pool!),
        schedules: new PgScheduleRepository(pool!),
      };
    },
  ]);
  beforeAll(async () => {
    const admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    pool = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
    });
    await applyInitialMigration(pool);
    await applyInitialMigration(pool);
  });
  afterAll(async () => {
    await pool!.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool!.end();
  });
}

describe.each(stores)("F-022 schedules on %s", (_, open) => {
  async function setup(start = at("02-01")) {
    const { devices, schedules } = await open();
    let clock = start;
    const build = (pausedApps: string[]) =>
      buildApp({
        version: "test",
        applications: registry(pausedApps),
        v2Enabled: true,
        repository: devices,
        scheduleRepository: schedules,
        now: () => new Date(clock).toISOString(),
      });
    let app = build([]);
    const call = (
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      payload?: object,
      secret?: string,
      appId = "ledger",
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
    const register = async (appId = "ledger") =>
      (
        await call(
          "POST",
          "/devices",
          {
            subscription: {
              endpoint: `https://push.example/${randomUUID()}`,
              expirationTime: null,
              keys: { p256dh: "p", auth: "a" },
            },
          },
          undefined,
          appId,
        )
      ).json() as { deviceId: string; deviceSecret: string };
    const device = await register();
    const deadline = (patch: object = {}) => ({
      deviceId: device.deviceId,
      revision: 1,
      status: "active",
      notificationKey: "review_due",
      routeKey: "review",
      time: "09:00",
      rule: { type: "once", date: "2027-02-16" },
      leadDays: [7],
      repeatDays: 3,
      periods: [{ from: "2027-01-01", to: null }],
      resolved: [] as string[],
      holdUntil: null,
      ...patch,
    });
    const monthly = (patch: object = {}) =>
      deadline({
        rule: {
          type: "monthly",
          start: "2027-01",
          until: null,
          everyMonths: 1,
          day: 10,
          shift: "none",
        },
        leadDays: [],
        ...patch,
      });
    const put = (id: string, body: object, secret = device.deviceSecret) =>
      call("PUT", `/schedules/${id}`, body, secret);
    const sent: { id: string; at: string; group: string; endpoint: string }[] =
      [];
    let respond: (id: string) => number | Promise<number> = () => 201;
    const dispatcher = (pausedApps: string[] = []) =>
      new ScheduleDispatcher(
        schedules,
        {
          send: async ({ payload, subscription }) => {
            const statusCode = await respond(payload.reminderId);
            if (statusCode < 300)
              sent.push({
                id: payload.reminderId,
                at: jst(new Date(clock).toISOString())!,
                group: payload.groupId!,
                endpoint: subscription.endpoint,
              });
            return { statusCode };
          },
        },
        registry(pausedApps),
        () => new Date(clock),
        300,
      );
    /** Polls every five minutes, exactly as production does. */
    const run = async (until: number, pausedApps: string[] = []) => {
      const target = dispatcher(pausedApps);
      while (clock <= until) {
        await target.recoverStaleClaims();
        await target.dispatchDue();
        clock += 5 * 60_000;
      }
    };
    /** Skips the per-device request limit, which is not under test. */
    const store = (id: string = randomUUID()) => {
      const { deviceId, revision, ...definition } =
        PutScheduleRequestSchema.parse(deadline());
      return schedules.put({
        id,
        appId: "ledger",
        deviceId,
        revision,
        definition,
        now: new Date(clock).toISOString(),
      });
    };
    return {
      store,
      call,
      register,
      device,
      deadline,
      monthly,
      put,
      sent,
      run,
      dispatcher,
      schedules,
      devices,
      respond: (next: typeof respond) => (respond = next),
      pause: (...pausedApps: string[]) => (app = build(pausedApps)),
      jump: (value: number) => (clock = value),
      get clock() {
        return clock;
      },
    };
  }

  it("P05 keeps notifying to 3 March with every screen closed", async () => {
    const t = await setup();
    const id = randomUUID();
    const response = await t.put(id, t.deadline());
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      appId: "ledger",
      scheduleId: id,
      revision: 1,
      nextAt: "2027-02-09T00:00:00.000Z",
      holidaysThrough: "2027-12-31",
    });
    for (const day of [
      "02-08",
      "02-15",
      "02-18",
      "02-21",
      "02-24",
      "02-27",
      "03-02",
    ]) {
      t.jump(at(day, "23:00"));
      await t.run(at(day, "23:00") + 24 * 3_600_000);
    }
    expect(t.sent.map((item) => item.at)).toEqual([
      "02-09T08:55",
      "02-16T08:55",
      "02-19T08:55",
      "02-22T08:55",
      "02-25T08:55",
      "02-28T08:55",
      "03-03T08:55",
    ]);
  });

  it("P18 P21 sends once after an outage and returns to the original dates", async () => {
    const t = await setup();
    const [deadline, payment] = [randomUUID(), randomUUID()];
    await t.put(deadline, t.deadline());
    await t.put(payment, t.monthly());
    await t.run(at("02-01", "10:00"));
    t.sent.length = 0;
    t.jump(at("02-14", "10:00"));
    await t.run(at("02-14", "12:00"));
    expect(t.sent.map((item) => item.id).sort()).toEqual(
      [deadline, payment].sort(),
    );
    const next = async (id: string) =>
      jst(
        (
          await t.call(
            "GET",
            `/schedules/${id}?deviceId=${t.device.deviceId}`,
            undefined,
            t.device.deviceSecret,
          )
        ).json().nextAt,
      );
    expect(await next(payment)).toBe("02-16T09:00");
    expect(await next(deadline)).toBe("02-16T09:00");
  });

  it("P09 keeps the newest answer when operations repeat or arrive in the wrong order", async () => {
    const t = await setup();
    const id = randomUUID();
    const registration = t.deadline({ revision: 1 });
    const answer = t.deadline({ revision: 2, resolved: ["once"] });
    expect((await t.put(id, answer)).statusCode).toBe(201);
    const late = await t.put(id, registration);
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe("STALE_REVISION");
    const replay = await t.put(id, answer);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ revision: 2, nextAt: null });
    expect(
      (await t.put(id, { ...answer, time: "10:00" })).json().error.code,
    ).toBe("STALE_REVISION");
    t.jump(at("02-16", "08:00"));
    await t.run(at("02-16", "10:00"));
    expect(t.sent).toEqual([]);
  });

  it("P06 undoing an answer resumes from the next date without an immediate notice", async () => {
    const t = await setup();
    const id = randomUUID();
    await t.put(id, t.deadline());
    t.jump(at("02-17"));
    await t.put(id, t.deadline({ revision: 2, resolved: ["once"] }));
    t.jump(at("02-23", "10:00"));
    await t.put(id, t.deadline({ revision: 3 }));
    await t.run(at("02-25", "10:00"));
    expect(t.sent.map((item) => item.at)).toEqual(["02-25T08:55"]);
  });

  it("P20 resolves one month at a time and keeps the rule for March", async () => {
    const t = await setup();
    const id = randomUUID();
    await t.put(id, t.monthly());
    t.jump(at("02-10", "08:00"));
    await t.run(at("02-10", "10:00"));
    t.sent.length = 0;
    t.jump(at("02-11"));
    await t.put(id, t.monthly({ revision: 2, resolved: ["2027-01"] }));
    t.jump(at("02-12", "20:00"));
    await t.run(at("02-13", "10:00"));
    expect(t.sent.map((item) => item.at)).toEqual(["02-13T08:55"]);
    const both = await t.put(
      id,
      t.monthly({ revision: 3, resolved: ["2027-01", "2027-02"] }),
    );
    expect(jst(both.json().nextAt)).toBe("03-10T09:00");
  });

  it("P14 follows the switch-off and switch-on example", async () => {
    const t = await setup(at("03-01"));
    const id = randomUUID();
    const march = {
      type: "monthly",
      start: "2027-03",
      until: null,
      everyMonths: 1,
      day: 10,
      shift: "none",
    };
    const body = (revision: number, periods: object[]) =>
      t.monthly({ rule: march, revision, periods });
    await t.put(id, body(1, [{ from: "2027-03-01", to: null }]));
    t.jump(at("03-15"));
    const off = { from: "2027-03-01", to: "2027-03-15" };
    expect((await t.put(id, body(2, [off]))).json().nextAt).toBeNull();
    t.jump(at("03-20"));
    const on = await t.put(
      id,
      body(3, [off, { from: "2027-03-20", to: null }]),
    );
    expect(jst(on.json().nextAt)).toBe("03-22T09:00");
  });

  it("P10 retries an occurrence, gives it up, and still sends the next one", async () => {
    const t = await setup(at("02-16", "08:00"));
    const id = randomUUID();
    await t.put(id, t.deadline());
    let attempts = 0;
    t.respond(() => {
      attempts += 1;
      return t.clock < at("02-17") ? 503 : 201;
    });
    await t.run(at("02-16", "20:00"));
    expect(attempts).toBe(4);
    t.jump(at("02-19", "08:00"));
    await t.run(at("02-19", "10:00"));
    expect(t.sent.map((item) => item.at)).toEqual(["02-19T08:55"]);
  });

  it("P10 recovers a delivery interrupted by a restart", async () => {
    const t = await setup(at("02-16", "08:55"));
    await t.put(randomUUID(), t.deadline());
    // The first process stops while the push service has not answered.
    await new Promise<void>((sending) => {
      t.respond(() => {
        sending();
        return new Promise<number>(() => undefined);
      });
      void t.dispatcher().dispatchDue();
    });
    t.respond(() => 201);
    await t.run(at("02-16", "09:30"));
    expect(t.sent).toHaveLength(1);
  });

  it("P10 disables only an expired device and never a replaced subscription", async () => {
    const t = await setup(at("02-16", "08:55"));
    const other = await t.register();
    const [gone, kept] = [randomUUID(), randomUUID()];
    await t.put(gone, t.deadline());
    await t.put(
      kept,
      t.deadline({ deviceId: other.deviceId }),
      other.deviceSecret,
    );
    t.respond((id) => (id === gone ? 410 : 201));
    await t.run(at("02-16", "09:10"));
    expect(t.sent.map((item) => item.id)).toEqual([kept]);
    expect(
      (await t.put(gone, t.deadline({ revision: 2 }))).json().error.code,
    ).toBe("DEVICE_UNAUTHORIZED");
  });

  it("P08 drops a delivery cancelled between selection and sending", async () => {
    const t = await setup(at("02-16", "08:55"));
    const id = randomUUID();
    await t.put(id, t.deadline());
    const original = t.schedules.confirmClaim.bind(t.schedules);
    t.schedules.confirmClaim = async (...input) => {
      await t.put(id, t.deadline({ revision: 2, resolved: ["once"] }));
      return original(...input);
    };
    await t.dispatcher().dispatchDue();
    t.schedules.confirmClaim = original;
    await t.run(at("02-16", "10:00"));
    expect(t.sent).toEqual([]);
  });

  it("P08 stops later repeats when the answer arrives during delivery", async () => {
    const t = await setup(at("02-16", "08:55"));
    const id = randomUUID();
    await t.put(id, t.deadline());
    t.respond(async () => {
      await t.put(id, t.deadline({ revision: 2, resolved: ["once"] }));
      return 201;
    });
    await t.run(at("02-16", "09:30"));
    t.jump(at("02-19", "08:00"));
    await t.run(at("02-19", "10:00"));
    expect(t.sent).toHaveLength(1);
  });

  it("P08 does not repeat an occurrence whose definition changed during delivery", async () => {
    const t = await setup(at("02-16", "08:55"));
    const id = randomUUID();
    await t.put(id, t.deadline());
    t.respond(async () => {
      await t.put(id, t.deadline({ revision: 2, repeatDays: 5 }));
      return 201;
    });
    await t.run(at("02-16", "09:30"));
    expect(t.sent).toHaveLength(1);
    t.respond(() => 201);
    t.jump(at("02-21", "08:00"));
    await t.run(at("02-21", "10:00"));
    expect(t.sent.map((item) => item.at)).toEqual([
      "02-16T08:55",
      "02-21T08:55",
    ]);
  });

  it("P13 delivers 101 schedules due at the same minute exactly once", async () => {
    const t = await setup(at("02-16", "08:55"));
    for (let index = 0; index < 101; index += 1) await t.store();
    await Promise.all([
      t.dispatcher().dispatchDue(),
      t.dispatcher().dispatchDue(),
    ]);
    expect(new Set(t.sent.map((item) => item.id)).size).toBe(101);
    expect(t.sent).toHaveLength(101);
    expect(new Set(t.sent.map((item) => item.group)).size).toBe(1);
  });

  it("P16 holds a paused app, accepts its answers and sends the rest once", async () => {
    const t = await setup();
    const [answered, open] = [randomUUID(), randomUUID()];
    await t.put(answered, t.deadline());
    await t.put(open, t.deadline());
    t.jump(at("02-16", "08:00"));
    await t.run(at("02-16", "10:00"), ["ledger"]);
    expect(t.sent).toEqual([]);
    await t.put(answered, t.deadline({ revision: 2, resolved: ["once"] }));
    await t.run(at("02-16", "11:00"));
    expect(t.sent.map((item) => item.id)).toEqual([open]);
  });

  it("P16 a paused app takes answers and tombstones but no new schedule", async () => {
    const t = await setup();
    const id = randomUUID();
    await t.put(id, t.deadline());
    t.pause("ledger");
    const refused = await t.put(randomUUID(), t.deadline());
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["retry-after"]).toBe("300");
    const answer = t.deadline({ revision: 2, resolved: ["once"] });
    expect((await t.put(id, answer)).statusCode).toBe(200);
    const stopped = t.deadline({ status: "stopped" });
    expect((await t.put(randomUUID(), stopped)).statusCode).toBe(201);
  });

  it("P10 keeps a device whose subscription was replaced while sending", async () => {
    const t = await setup(at("02-16", "08:55"));
    await t.put(randomUUID(), t.deadline());
    t.respond(async () => {
      t.respond(() => 201);
      await t.devices.updateSubscription(
        t.device.deviceId,
        {
          endpoint: "https://push.example/new",
          expirationTime: null,
          keys: { p256dh: "p2", auth: "a2" },
        },
        new Date(t.clock).toISOString(),
      );
      return 410;
    });
    await t.run(at("02-16", "09:10"));
    expect(t.sent.map((item) => item.endpoint)).toEqual([
      "https://push.example/new",
    ]);
  });

  it("P10 ignores a result that arrives after its claim was recovered", async () => {
    const t = await setup(at("02-16", "08:55"));
    const id = randomUUID();
    await t.put(id, t.deadline());
    let finish: (statusCode: number) => void = () => undefined;
    let first = Promise.resolve();
    await new Promise<void>((sending) => {
      t.respond(() => {
        sending();
        return new Promise<number>((resolve) => (finish = resolve));
      });
      first = t.dispatcher().dispatchDue();
    });
    t.respond(() => 201);
    await t.run(at("02-16", "09:30"));
    finish(503);
    await first;
    const stored = await t.schedules.find(t.device.deviceId, id);
    expect(stored).toMatchObject({ attemptCount: 0, retryAt: null });
    expect(jst(stored!.nextAt)).toBe("02-19T09:00");
  });

  it("P13 limits active schedules but always allows stopping one", async () => {
    const t = await setup();
    const first = randomUUID();
    await t.store(first);
    for (let index = 1; index < MAX_ACTIVE_SCHEDULES; index += 1)
      await t.store();
    expect((await t.store()).kind).toBe("too_many");
    const stop = t.deadline({ revision: 2, status: "stopped" });
    expect((await t.put(first, stop)).json().nextAt).toBeNull();
    expect((await t.store()).kind).toBe("created");
  }, 60_000);

  it("P01 P15 refuses other owners, other apps and any private field", async () => {
    const t = await setup();
    const id = randomUUID();
    await t.put(id, t.deadline());
    const stranger = await t.register();
    expect(
      (
        await t.put(
          id,
          t.deadline({ deviceId: stranger.deviceId, revision: 9 }),
          stranger.deviceSecret,
        )
      ).json().error.code,
    ).toBe("SCHEDULE_NOT_FOUND");
    expect((await t.put(id, t.deadline(), "wrong")).statusCode).toBe(401);
    expect(
      (
        await t.call(
          "GET",
          `/schedules/${id}?deviceId=${stranger.deviceId}`,
          undefined,
          stranger.deviceSecret,
        )
      ).statusCode,
    ).toBe(404);
    const other = await t.register("other");
    expect(
      (
        await t.call(
          "PUT",
          `/schedules/${id}`,
          t.deadline({ deviceId: other.deviceId }),
          other.deviceSecret,
          "other",
        )
      ).statusCode,
    ).toBe(404);
    for (const field of ["title", "name", "amount", "memo", "url", "email"])
      expect(
        (await t.put(randomUUID(), t.deadline({ [field]: "PRIVATE" })))
          .statusCode,
      ).toBe(400);
    expect(
      (
        await t.put(
          randomUUID(),
          t.deadline({ notificationKey: "someone_elses_key" }),
        )
      ).statusCode,
    ).toBe(400);
  });
});

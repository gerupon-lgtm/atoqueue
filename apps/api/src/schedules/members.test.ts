import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import webpush from "web-push";
import { ApplicationRegistry } from "../applications/registry.js";
import { applyInitialMigration } from "../db/migrate.js";
import { buildApp } from "../server.js";
import { ScheduleDispatcher } from "./schedule-dispatcher.js";
import { scheduleDatabase } from "./test-database.js";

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
const registry = new ApplicationRegistry(
  [entry("ledger"), entry("second")],
  false,
  [],
  ["ledger", "second"],
);
const at = (day: string, time = "09:00") =>
  Date.parse(`2027-${day}T${time}:00+09:00`);
const database = scheduleDatabase();
const recoveryCode = () =>
  Array.from(
    { length: 20 },
    () => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[randomInt(32)],
  ).join("");

interface Member {
  memberId: string;
  memberSecret: string;
  role: string;
}
interface Device {
  deviceId: string;
  deviceSecret: string;
}

describe.skipIf(!database)("F-022 linked devices", () => {
  async function setup() {
    const stores = await database!.open();
    let clock = at("02-01");
    const logs: string[] = [];
    const now = () => new Date(clock).toISOString();
    const build = () =>
      buildApp({
        version: "test",
        applications: registry,
        v2Enabled: true,
        repository: stores.devices,
        scheduling: stores,
        now,
        logger: { write: (line) => logs.push(line) },
      });
    let app = build();
    const call = async (
      method: "GET" | "POST" | "PUT" | "DELETE",
      path: string,
      payload?: object,
      secret?: string,
      appId = "ledger",
    ) => {
      const response = await app.inject({
        method,
        url: `/v2/apps/${appId}${path}`,
        headers: {
          origin: `https://${appId}.example`,
          "idempotency-key": randomUUID(),
          ...(secret ? { authorization: `Bearer ${secret}` } : {}),
        },
        ...(payload ? { payload } : {}),
      });
      return {
        status: response.statusCode,
        body: response.body ? response.json() : null,
        code: response.body ? response.json().error?.code : undefined,
      };
    };
    const device = async (name: string, appId = "ledger") => {
      const { deviceId, deviceSecret } = (
        await call(
          "POST",
          "/devices",
          {
            subscription: {
              endpoint: `https://push.example/${name}`,
              expirationTime: null,
              keys: { p256dh: "p", auth: "a" },
            },
          },
          undefined,
          appId,
        )
      ).body as Device;
      return { deviceId, deviceSecret };
    };
    const create = async (payload: object = {}) =>
      (await call("POST", "/members", payload)).body as Member;
    const issue = (by: Member) =>
      call("POST", `/members/${by.memberId}/codes`, {}, by.memberSecret);
    const join = async (by: Member, payload: object = {}) => {
      const { code } = (await issue(by)).body;
      return (await call("POST", "/members/accept", { code, ...payload }))
        .body as Member;
    };
    const list = (by: Member) =>
      call("GET", `/members/${by.memberId}`, undefined, by.memberSecret);
    const request = (by: Member) =>
      call(
        "POST",
        `/members/${by.memberId}/management-request`,
        {},
        by.memberSecret,
      );
    const setRole = (
      by: Member,
      target: Member,
      role: string,
      checkNumber?: string,
    ) =>
      call(
        "PUT",
        `/members/${target.memberId}/role`,
        {
          by: by.memberId,
          role,
          ...(checkNumber ? { checkNumber } : {}),
        },
        by.memberSecret,
      );
    const approve = async (by: Member, target: Member) =>
      setRole(by, target, "manager", (await request(target)).body.checkNumber);
    const receive = (by: Member, target: Device | null) =>
      call(
        "PUT",
        `/members/${by.memberId}/receiving`,
        { device: target },
        by.memberSecret,
      );
    const leave = (by: Member, target = by) =>
      call(
        "DELETE",
        `/members/${target.memberId}?by=${by.memberId}`,
        undefined,
        by.memberSecret,
      );
    const keep = (by: Member, code: string) =>
      call(
        "PUT",
        `/members/${by.memberId}/recovery-code`,
        { code },
        by.memberSecret,
      );
    const recovery = (code: string, to?: Device) => ({
      code,
      memberId: randomUUID(),
      memberSecret: randomBytes(32).toString("base64url"),
      newCode: recoveryCode(),
      ...(to ? { device: to } : {}),
    });
    const recover = async (request: ReturnType<typeof recovery>) => {
      const { status, code, body } = await call(
        "POST",
        "/members/recover",
        request,
      );
      return { status, code, body, member: { ...request, role: "manager" } };
    };
    const definition = (patch: object = {}) => ({
      revision: 1,
      status: "active",
      notificationKey: "review_due",
      routeKey: "review",
      time: "09:00",
      rule: {
        type: "monthly",
        start: "2027-01",
        until: null,
        everyMonths: 1,
        day: 10,
        shift: "none",
      },
      leadDays: [],
      repeatDays: 3,
      periods: [{ from: "2027-01-01", to: null }],
      resolved: [] as string[],
      holdUntil: null,
      ...patch,
    });
    const put = (by: Member, id: string, patch: object = {}) =>
      call(
        "PUT",
        `/schedules/${id}`,
        { memberId: by.memberId, ...definition(patch) },
        by.memberSecret,
      );
    const read = (by: Member, id: string) =>
      call(
        "GET",
        `/schedules/${id}?memberId=${by.memberId}`,
        undefined,
        by.memberSecret,
      );
    const sent: [string, string][] = [];
    let respond: (endpoint: string) => number = () => 201;
    const dispatcher = new ScheduleDispatcher(
      stores.schedules,
      {
        send: async ({ payload, subscription }) => {
          const name = subscription.endpoint.split("/").pop()!;
          const statusCode = respond(name);
          if (statusCode < 300) sent.push([name, payload.reminderId]);
          return { statusCode };
        },
      },
      registry,
      () => new Date(clock),
      300,
    );
    const poll = async (value: number) => {
      clock = value;
      sent.length = 0;
      await dispatcher.recoverStaleClaims();
      await dispatcher.dispatchDue();
      return sent.map(([name]) => name).sort();
    };
    /** A phone that manages and receives, as every first device does. */
    const phone = await device("phone");
    const owner = await create({ device: phone });
    return {
      ...stores,
      call,
      device,
      create,
      issue,
      join,
      list,
      request,
      setRole,
      approve,
      receive,
      leave,
      keep,
      recovery,
      recover,
      definition,
      put,
      read,
      poll,
      sent,
      logs,
      phone,
      owner,
      respond: (next: typeof respond) => (respond = next),
      jump: (value: number) => (clock = value),
      /** Request limits live in memory, so a restart resets them. */
      restart: () => (app = build()),
    };
  }

  it("P03 lets exactly one device use a code, by QR or by digits", async () => {
    const t = await setup();
    const issued = await t.issue(t.owner);
    expect(issued.status).toBe(201);
    expect(issued.body.code).toMatch(/^\d{8}$/);
    const accept = () =>
      t.call("POST", "/members/accept", { code: issued.body.code });
    const results = await Promise.all([accept(), accept(), accept()]);
    expect(results.map((item) => item.status).sort()).toEqual([201, 404, 404]);
    expect(results.find((item) => item.status === 404)!.code).toBe(
      "LINK_CODE_INVALID",
    );
    expect(results.find((item) => item.status === 201)!.body.role).toBe(
      "receiver",
    );
  });

  it("P03 refuses expired and replaced codes and codes of another app", async () => {
    const t = await setup();
    const first = (await t.issue(t.owner)).body;
    const second = (await t.issue(t.owner)).body;
    const accept = (code: string, appId = "ledger") =>
      t.call("POST", "/members/accept", { code }, undefined, appId);
    expect((await accept(first.code)).code).toBe("LINK_CODE_INVALID");
    expect((await accept(second.code, "second")).code).toBe(
      "LINK_CODE_INVALID",
    );
    t.jump(Date.parse(second.expiresAt));
    expect((await accept(second.code)).code).toBe("LINK_CODE_INVALID");
  });

  it("P03 stops guessing after repeated wrong codes", async () => {
    const t = await setup();
    const statuses = [];
    for (let index = 0; index < 12; index += 1)
      statuses.push(
        (await t.call("POST", "/members/accept", { code: "00000000" })).status,
      );
    expect(statuses.slice(0, 10)).not.toContain(429);
    expect(statuses.at(-1)).toBe(429);
  });

  it("P03 gives a receiver no management and no view of the others", async () => {
    const t = await setup();
    const id = randomUUID();
    await t.put(t.owner, id);
    const tablet = await t.join(t.owner);
    expect((await t.put(tablet, id, { revision: 2 })).code).toBe(
      "MANAGER_REQUIRED",
    );
    expect((await t.put(tablet, randomUUID())).code).toBe("MANAGER_REQUIRED");
    expect((await t.read(tablet, id)).code).toBe("MANAGER_REQUIRED");
    expect((await t.issue(tablet)).code).toBe("MANAGER_REQUIRED");
    expect((await t.setRole(tablet, tablet, "manager")).code).toBe(
      "MANAGER_REQUIRED",
    );
    expect((await t.leave(tablet, t.owner)).code).toBe("MANAGER_REQUIRED");
    const seen = (await t.list(tablet)).body.members;
    expect(seen.map((item: Member) => item.memberId)).toEqual([
      tablet.memberId,
    ]);
  });

  it("P04 needs the number shown on the new device before it can manage", async () => {
    const t = await setup();
    const id = randomUUID();
    await t.put(t.owner, id);
    const pc = await t.join(t.owner);
    expect((await t.setRole(t.owner, pc, "manager", "0000")).code).toBe(
      "CHECK_NUMBER_MISMATCH",
    );
    const { checkNumber } = (await t.request(pc)).body;
    expect(checkNumber).toMatch(/^\d{4}$/);
    const pending = (await t.list(t.owner)).body.members;
    expect(
      pending.find((item: Member) => item.memberId === pc.memberId),
    ).toMatchObject({ role: "receiver", requested: true });
    expect(JSON.stringify(pending)).not.toContain(checkNumber);
    const wrong = checkNumber === "1234" ? "4321" : "1234";
    expect((await t.setRole(t.owner, pc, "manager", wrong)).code).toBe(
      "CHECK_NUMBER_MISMATCH",
    );
    // One wrong number ends the request, so it cannot be guessed.
    expect((await t.setRole(t.owner, pc, "manager", checkNumber)).code).toBe(
      "CHECK_NUMBER_MISMATCH",
    );
    expect((await t.approve(t.owner, pc)).status).toBe(200);
    expect((await t.put(pc, id, { revision: 2, base: 1 })).status).toBe(200);
    await t.setRole(t.owner, pc, "receiver");
    expect(
      (await t.put(pc, id, { revision: 3, base: 2, resolved: ["2027-01"] }))
        .code,
    ).toBe("MANAGER_REQUIRED");
    expect((await t.read(t.owner, id)).body.revision).toBe(2);
  });

  it("names the group alike for its devices and anew after a recovery", async () => {
    const t = await setup();
    const pc = await t.join(t.owner);
    const group = async (by: Member) => (await t.list(by)).body.groupId;
    const { groupId } = pc as Member & { groupId: string };
    expect([await group(t.owner), await group(pc)]).toEqual([groupId, groupId]);
    expect(await group(await t.create())).not.toBe(groupId);
    const code = recoveryCode();
    await t.keep(t.owner, code);
    expect(await group((await t.recover(t.recovery(code))).member)).not.toBe(
      groupId,
    );
  });

  it("P02 manages from a computer that never allowed notifications", async () => {
    const t = await setup();
    const pc = await t.join(t.owner);
    await t.approve(t.owner, pc);
    const id = randomUUID();
    expect((await t.put(pc, id)).status).toBe(201);
    expect(await t.poll(at("02-10", "08:55"))).toEqual(["phone"]);
    await t.put(pc, id, {
      revision: 2,
      base: 1,
      resolved: ["2027-01", "2027-02"],
    });
    expect(await t.poll(at("02-13", "08:55"))).toEqual([]);
  });

  it("P07 sends to every receiving device and drops only the answered one", async () => {
    const t = await setup();
    const members = [];
    for (const name of ["tablet", "laptop"])
      members.push(await t.join(t.owner, { device: await t.device(name) }));
    const [first, second] = [randomUUID(), randomUUID()];
    await t.put(t.owner, first);
    await t.put(t.owner, second);
    expect(await t.poll(at("02-10", "08:55"))).toEqual([
      "laptop",
      "laptop",
      "phone",
      "phone",
      "tablet",
      "tablet",
    ]);
    await t.put(t.owner, first, {
      revision: 2,
      base: 1,
      resolved: ["2027-01", "2027-02"],
    });
    expect(await t.poll(at("02-13", "08:55"))).toEqual([
      "laptop",
      "phone",
      "tablet",
    ]);
    expect(new Set(t.sent.map(([, id]) => id))).toEqual(new Set([second]));
  });

  it("P07 never mixes two groups or two applications", async () => {
    const t = await setup();
    const id = randomUUID();
    await t.put(t.owner, id);
    const stranger = await t.create({ device: await t.device("stranger") });
    expect((await t.put(stranger, id, { revision: 2, base: 1 })).code).toBe(
      "SCHEDULE_NOT_FOUND",
    );
    expect((await t.read(stranger, id)).code).toBe("SCHEDULE_NOT_FOUND");
    expect((await t.leave(stranger, t.owner)).code).toBe("MEMBER_NOT_FOUND");
    expect(
      (
        await t.call(
          "GET",
          `/members/${t.owner.memberId}`,
          undefined,
          t.owner.memberSecret,
          "second",
        )
      ).code,
    ).toBe("MEMBER_UNAUTHORIZED");
    expect(await t.poll(at("02-10", "08:55"))).toEqual(["phone"]);
  });

  it("P02 P10 retries one device without repeating the others", async () => {
    const t = await setup();
    await t.join(t.owner, { device: await t.device("tablet") });
    await t.join(t.owner, { device: await t.device("gone") });
    await t.put(t.owner, randomUUID());
    t.respond((name) =>
      name === "tablet" ? 503 : name === "gone" ? 410 : 201,
    );
    expect(await t.poll(at("02-10", "08:55"))).toEqual(["phone"]);
    t.respond(() => 201);
    expect(await t.poll(at("02-10", "09:00"))).toEqual(["tablet"]);
    expect(await t.poll(at("02-13", "08:55"))).toEqual(["phone", "tablet"]);
  });

  it("P08 drops a waiting retry once the item is answered", async () => {
    const t = await setup();
    const id = randomUUID();
    await t.put(t.owner, id);
    t.respond(() => 503);
    await t.poll(at("02-10", "08:55"));
    await t.put(t.owner, id, {
      revision: 2,
      base: 1,
      resolved: ["2027-01", "2027-02"],
    });
    t.respond(() => 201);
    expect(await t.poll(at("02-10", "09:30"))).toEqual([]);
  });

  it("P02 stopping one phone keeps the rules and the other devices", async () => {
    const t = await setup();
    // The list is ordered by the time of joining.
    t.jump(at("02-01", "09:01"));
    await t.join(t.owner, { device: await t.device("tablet") });
    const id = randomUUID();
    await t.put(t.owner, id);
    const receiving = async () =>
      (await t.list(t.owner)).body.members.map(
        (item: { receiving: boolean }) => item.receiving,
      );
    expect(await receiving()).toEqual([true, true]);
    expect((await t.receive(t.owner, null)).status).toBe(200);
    expect(await receiving()).toEqual([false, true]);
    expect(await t.poll(at("02-10", "08:55"))).toEqual(["tablet"]);
    // Turning it on again uses a new subscription and sends nothing late.
    const again = await t.device("phone-again");
    await t.receive(t.owner, again);
    expect(await t.poll(at("02-11", "10:00"))).toEqual([]);
    // A late reply for the old subscription does not stop the new one.
    await t.call(
      "DELETE",
      `/devices/${t.phone.deviceId}`,
      undefined,
      t.phone.deviceSecret,
    );
    expect(await t.poll(at("02-13", "08:55"))).toEqual([
      "phone-again",
      "tablet",
    ]);
    await t.call(
      "DELETE",
      `/devices/${again.deviceId}`,
      undefined,
      again.deviceSecret,
    );
    expect(await receiving()).toEqual([false, true]);
  });

  it("P02 only binds a device that proves its own secret", async () => {
    const t = await setup();
    const stranger = await t.create();
    expect(
      (
        await t.receive(stranger, {
          deviceId: t.phone.deviceId,
          deviceSecret: "wrong",
        })
      ).code,
    ).toBe("DEVICE_UNAUTHORIZED");
    const other = await t.device("other-app", "second");
    expect((await t.receive(stranger, other)).code).toBe("DEVICE_NOT_FOUND");
  });

  it("X03 keeps both answers when two managers answer different months", async () => {
    const t = await setup();
    const pc = await t.join(t.owner);
    await t.approve(t.owner, pc);
    const id = randomUUID();
    await t.put(t.owner, id);
    const mine = { revision: 2, base: 1, resolved: ["2027-01"] };
    expect((await t.put(t.owner, id, mine)).status).toBe(200);
    // The other device made several offline changes, so its number is higher.
    const theirs = { revision: 5, base: 1, resolved: ["2027-02"] };
    expect((await t.put(pc, id, theirs)).code).toBe("STALE_REVISION");
    const latest = (await t.read(pc, id)).body;
    expect(latest).toMatchObject({
      revision: 2,
      definition: { resolved: ["2027-01"] },
    });
    await t.put(pc, id, {
      revision: 6,
      base: 2,
      resolved: ["2027-01", "2027-02"],
    });
    // A lost reply is answered the same way again.
    const replay = await t.put(pc, id, {
      revision: 6,
      base: 2,
      resolved: ["2027-01", "2027-02"],
    });
    expect(replay.status).toBe(200);
    expect(await t.poll(at("02-13", "08:55"))).toEqual([]);
  });

  it("removes a lost device at once and protects the last manager", async () => {
    const t = await setup();
    const tablet = await t.join(t.owner, { device: await t.device("tablet") });
    await t.put(t.owner, randomUUID());
    expect((await t.leave(t.owner)).code).toBe("LAST_MANAGER");
    expect((await t.setRole(t.owner, t.owner, "receiver")).code).toBe(
      "LAST_MANAGER",
    );
    expect((await t.leave(t.owner, tablet)).status).toBe(204);
    expect((await t.list(tablet)).code).toBe("MEMBER_UNAUTHORIZED");
    expect(await t.poll(at("02-10", "08:55"))).toEqual(["phone"]);
    // Alone, leaving ends the group and all of its notices.
    expect((await t.leave(t.owner)).status).toBe(204);
    expect(await t.poll(at("02-13", "08:55"))).toEqual([]);
  });

  it("adopts a device and schedules registered before linking existed", async () => {
    const t = await setup();
    const old = await t.device("old");
    const id = randomUUID();
    const legacy = (patch: object = {}) =>
      t.call(
        "PUT",
        `/schedules/${id}`,
        { deviceId: old.deviceId, ...t.definition(patch) },
        old.deviceSecret,
      );
    expect((await legacy()).status).toBe(201);
    const member = await t.create({ device: old });
    expect(member.role).toBe("manager");
    expect((await t.read(member, id)).body.revision).toBe(1);
    expect((await t.put(member, id, { revision: 2, base: 1 })).status).toBe(
      200,
    );
    // The page that is still open in the previous version keeps working.
    expect((await legacy({ revision: 3 })).status).toBe(200);
    // A repeated adoption after a lost reply stays in the same group.
    const again = await t.create({ device: old });
    expect(again.memberId).toBe(member.memberId);
    expect(await t.poll(at("02-10", "08:55"))).toEqual(["old"]);
  });

  it("migrates rows stored by mvp-1.39.0 without losing a notice", async () => {
    const t = await setup();
    const old = await t.device("old");
    const id = randomUUID();
    const { revision, ...definition } = t.definition();
    await database!.pool.query(
      `INSERT INTO notification_schedules
       (id, app_id, device_id, revision, status, definition, floor_at, next_at, claim_id, claimed_at, created_at, updated_at)
       VALUES ($1,'ledger',$2,$3,'active',$4,$5,$6,'in-flight',$5,$5,$5)`,
      [
        id,
        old.deviceId,
        revision,
        JSON.stringify(definition),
        "2027-02-01T00:00:00.000Z",
        "2027-02-10T00:00:00.000Z",
      ],
    );
    await applyInitialMigration(database!.pool);
    await applyInitialMigration(database!.pool);
    expect(await t.poll(at("02-10", "08:55"))).toEqual(["old"]);
    const member = await t.create({ device: old });
    expect((await t.read(member, id)).body.revision).toBe(1);
  });

  it("P12 one code ends every old device, code and notice at once", async () => {
    const t = await setup();
    const code = recoveryCode();
    const kept = await t.keep(t.owner, code);
    expect(kept.status).toBe(200);
    expect(kept.body).toEqual({
      recoveryCodeAt: (await t.list(t.owner)).body.recoveryCodeAt,
    });
    const tablet = await t.device("tablet");
    const receiver = await t.join(t.owner, { device: tablet });
    const id = randomUUID();
    await t.put(t.owner, id);
    const link = (await t.issue(t.owner)).body.code;
    const preview = await t.call("POST", "/members/recover/preview", { code });
    expect(preview.body).toEqual({ members: 2, receiving: 2, schedules: 1 });
    // Looking does not change anything yet.
    expect((await t.list(t.owner)).status).toBe(200);

    const fresh = await t.device("fresh");
    const { status, body, member } = await t.recover(t.recovery(code, fresh));
    expect(status).toBe(201);
    expect(body).toEqual({
      role: "manager",
      groupId: (await t.list(member)).body.groupId,
      recoveryCodeAt: (await t.list(member)).body.recoveryCodeAt,
    });
    expect((await t.list(member)).body.members).toMatchObject([
      { memberId: member.memberId, role: "manager", receiving: true },
    ]);
    for (const old of [t.owner, receiver]) {
      expect((await t.list(old)).code).toBe("MEMBER_UNAUTHORIZED");
      expect((await t.put(old, id, { revision: 2, base: 1 })).code).toBe(
        "MEMBER_UNAUTHORIZED",
      );
    }
    expect((await t.call("POST", "/members/accept", { code: link })).code).toBe(
      "LINK_CODE_INVALID",
    );
    // An old device cannot start a second set with its registration either.
    expect((await t.call("POST", "/members", { device: t.phone })).code).toBe(
      "DEVICE_UNAUTHORIZED",
    );
    expect(await t.poll(at("02-10", "08:55"))).toEqual([]);
    expect((await t.read(member, id)).code).toBe("SCHEDULE_NOT_FOUND");
    // Only what is registered again is sent, and only to the new device.
    await t.put(member, randomUUID());
    expect(await t.poll(at("03-10", "08:55"))).toEqual(["fresh"]);
  });

  it("P12 accepts a repeated request after a lost reply, and nothing else", async () => {
    const t = await setup();
    const code = recoveryCode();
    await t.keep(t.owner, code);
    const request = t.recovery(code);
    expect((await t.recover(request)).status).toBe(201);
    expect((await t.recover(request)).status).toBe(201);
    expect((await t.list({ ...request, role: "manager" })).status).toBe(200);
    expect((await t.recover(t.recovery(code))).code).toBe(
      "RECOVERY_CODE_INVALID",
    );
    expect(
      (await t.recover({ ...request, memberSecret: "x".repeat(43) })).code,
    ).toBe("RECOVERY_CODE_INVALID");
    // The new code takes over from the used one.
    expect((await t.recover(t.recovery(request.newCode))).status).toBe(201);
    expect((await t.recover(request)).code).toBe("RECOVERY_CODE_INVALID");
  });

  it("P12 lets only one of two simultaneous recoveries win", async () => {
    const t = await setup();
    const code = recoveryCode();
    await t.keep(t.owner, code);
    const results = await Promise.all(
      [1, 2, 3].map(() => t.recover(t.recovery(code))),
    );
    expect(results.map((item) => item.status).sort()).toEqual([201, 404, 404]);
  });

  it("P12 recovers a group whose last manager is lost, from a receiver", async () => {
    const t = await setup();
    const code = recoveryCode();
    await t.keep(t.owner, code);
    const tablet = await t.device("tablet");
    await t.join(t.owner, { device: tablet });
    const { member } = await t.recover(t.recovery(code, tablet));
    await t.put(member, randomUUID());
    expect(await t.poll(at("02-10", "08:55"))).toEqual(["tablet"]);
  });

  it("P12 stops a notice that waits for a retry while recovering", async () => {
    const t = await setup();
    const code = recoveryCode();
    await t.keep(t.owner, code);
    await t.put(t.owner, randomUUID());
    t.respond(() => 500);
    await t.poll(at("02-10", "08:55"));
    t.respond(() => 201);
    await t.recover(t.recovery(code));
    expect(await t.poll(at("02-10", "10:00"))).toEqual([]);
  });

  it("P12 leaves other groups and applications alone", async () => {
    const t = await setup();
    const code = recoveryCode();
    await t.keep(t.owner, code);
    const other = await t.create({ device: await t.device("other") });
    await t.put(other, randomUUID());
    expect(
      (
        await t.call(
          "POST",
          "/members/recover",
          t.recovery(code),
          undefined,
          "second",
        )
      ).code,
    ).toBe("RECOVERY_CODE_INVALID");
    await t.recover(t.recovery(code));
    expect(await t.poll(at("02-10", "08:55"))).toEqual(["other"]);
  });

  it("P12 replaces the code only for a manager and says since when", async () => {
    const t = await setup();
    const [first, second] = [recoveryCode(), recoveryCode()];
    expect((await t.list(t.owner)).body.recoveryCodeAt).toBeNull();
    await t.keep(t.owner, first);
    t.jump(at("02-02"));
    await t.keep(t.owner, second);
    expect((await t.list(t.owner)).body.recoveryCodeAt).toBe(
      new Date(at("02-02")).toISOString(),
    );
    const receiver = await t.join(t.owner);
    expect((await t.keep(receiver, first)).code).toBe("MANAGER_REQUIRED");
    expect((await t.list(receiver)).body.recoveryCodeAt).toBeNull();
    expect((await t.recover(t.recovery(first))).code).toBe(
      "RECOVERY_CODE_INVALID",
    );
    expect((await t.keep(t.owner, "12345678")).status).toBe(400);
  });

  it("P12 ends the code together with the group", async () => {
    const t = await setup();
    const code = recoveryCode();
    await t.keep(t.owner, code);
    await t.leave(t.owner);
    expect((await t.recover(t.recovery(code))).code).toBe(
      "RECOVERY_CODE_INVALID",
    );
  });

  it("P12 limits tries, and never stores or logs a recovery code", async () => {
    const t = await setup();
    const code = recoveryCode();
    await t.keep(t.owner, code);
    const request = t.recovery(code);
    await t.recover(request);
    const rows = JSON.stringify([
      (await database!.pool.query("SELECT * FROM notification_members")).rows,
      (await database!.pool.query("SELECT * FROM notification_recovery_codes"))
        .rows,
    ]);
    for (const secret of [code, request.newCode, request.memberSecret])
      expect(rows + t.logs.join("")).not.toContain(secret);
    const statuses = [];
    for (let index = 0; index < 12; index += 1)
      statuses.push(
        (
          await t.call("POST", "/members/recover/preview", {
            code: recoveryCode(),
          })
        ).status,
      );
    expect(statuses[0]).toBe(404);
    expect(statuses.at(-1)).toBe(429);
  });

  it("P15 stores and logs no code, number, secret or private field", async () => {
    const t = await setup();
    const { code } = (await t.issue(t.owner)).body;
    const pc = (await t.call("POST", "/members/accept", { code }))
      .body as Member;
    const { checkNumber } = (await t.request(pc)).body;
    const rows = JSON.stringify([
      (await database!.pool.query("SELECT * FROM notification_members")).rows,
      (await database!.pool.query("SELECT * FROM notification_link_codes"))
        .rows,
    ]);
    for (const secret of [code, pc.memberSecret, t.owner.memberSecret])
      expect(rows + t.logs.join("")).not.toContain(secret);
    expect(t.logs.join("")).not.toContain(`"${checkNumber}"`);
    for (const field of ["name", "label", "email"])
      expect(
        (await t.call("POST", "/members", { [field]: "PRIVATE" })).status,
      ).toBe(400);
  });
});

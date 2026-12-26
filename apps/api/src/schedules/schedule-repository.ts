import { randomUUID } from "node:crypto";
import type { ScheduleDefinition } from "@atoqueue/contracts";
import type { Pool, PoolClient } from "pg";
import type { DeviceRepository } from "../devices/device-repository.js";
import type { PushSubscriptionRecord } from "../push/push-client.js";
import {
  createSchedule,
  dueFire,
  recordFailure,
  recordSent,
  releaseClaim,
  replaceSchedule,
  type PutScheduleInput,
  type ScheduleRecord,
} from "./schedule-state.js";

/** A technical ceiling, not a product limit. Stopped schedules are free. */
export const MAX_ACTIVE_SCHEDULES = 1_000;

export type PutScheduleResult =
  | { kind: "created" | "updated" | "replay"; record: ScheduleRecord }
  | { kind: "stale" | "missing" | "too_many" | "creation_refused" };
export interface ClaimedSchedule {
  id: string;
  claimId: string;
}
export interface ConfirmedSchedule extends ClaimedSchedule {
  appId: string;
  deviceId: string;
  notificationKey: string;
  routeKey: string;
  fireAt: string;
  attemptCount: number;
  subscription: PushSubscriptionRecord;
}

export interface ScheduleRepository {
  put(
    input: PutScheduleInput,
    allowCreation?: boolean,
  ): Promise<PutScheduleResult>;
  find(deviceId: string, id: string): Promise<ScheduleRecord | undefined>;
  claimDue(input: {
    now: string;
    dueBefore: string;
    appIds: readonly string[];
    limit: number;
  }): Promise<ClaimedSchedule[]>;
  /** Re-reads the schedule; undefined means there is nothing left to send. */
  confirmClaim(
    claim: ClaimedSchedule,
    dueBefore: string,
  ): Promise<ConfirmedSchedule | undefined>;
  markSent(item: ConfirmedSchedule, now: string): Promise<void>;
  markFailed(
    item: ConfirmedSchedule,
    now: string,
    errorCode: string,
  ): Promise<void>;
  /** False when the device has been given a new subscription meanwhile. */
  disableDevice(
    item: ConfirmedSchedule,
    now: string,
    errorCode: string,
  ): Promise<boolean>;
  recoverStaleClaims(before: string): Promise<void>;
}

const isActive = (record: ScheduleRecord | undefined) =>
  record?.definition.status === "active";

/** Shared by both stores so that the memory store proves the same rules. */
function decidePut(
  current: ScheduleRecord | undefined,
  input: PutScheduleInput,
  allowCreation: boolean,
): PutScheduleResult {
  if (!current) {
    // A stopped entry is always kept: a late registration must stay stale.
    if (!allowCreation && input.definition.status === "active")
      return { kind: "creation_refused" };
    return { kind: "created", record: createSchedule(input) };
  }
  if (current.deviceId !== input.deviceId || current.appId !== input.appId)
    return { kind: "missing" };
  const next = replaceSchedule(current, input);
  if (next === "stale") return { kind: "stale" };
  return next === "replay"
    ? { kind: "replay", record: current }
    : { kind: "updated", record: next };
}

const confirmed = (
  record: ScheduleRecord,
  claimId: string,
  fireAt: string,
  subscription: PushSubscriptionRecord,
): ConfirmedSchedule => ({
  id: record.id,
  claimId,
  appId: record.appId,
  deviceId: record.deviceId,
  notificationKey: record.definition.notificationKey,
  routeKey: record.definition.routeKey,
  fireAt,
  attemptCount: record.attemptCount,
  subscription,
});
const pick = (device: PushSubscriptionRecord): PushSubscriptionRecord => ({
  endpoint: device.endpoint,
  p256dh: device.p256dh,
  auth: device.auth,
});
const sameSubscription = (
  left: PushSubscriptionRecord,
  right: PushSubscriptionRecord,
) =>
  left.endpoint === right.endpoint &&
  left.p256dh === right.p256dh &&
  left.auth === right.auth;

export class InMemoryScheduleRepository implements ScheduleRepository {
  private readonly records = new Map<string, ScheduleRecord>();
  constructor(private readonly devices: DeviceRepository) {}

  async put(
    input: PutScheduleInput,
    allowCreation = true,
  ): Promise<PutScheduleResult> {
    const current = this.records.get(input.id);
    const result = decidePut(current, input, allowCreation);
    if (!("record" in result) || result.kind === "replay") return result;
    if (isActive(result.record) && !isActive(current)) {
      const active = [...this.records.values()].filter(
        (item) => item.deviceId === input.deviceId && isActive(item),
      );
      if (active.length >= MAX_ACTIVE_SCHEDULES) return { kind: "too_many" };
    }
    this.records.set(input.id, result.record);
    return result;
  }

  async find(deviceId: string, id: string) {
    const record = this.records.get(id);
    return record?.deviceId === deviceId ? record : undefined;
  }

  async claimDue({
    now,
    dueBefore,
    appIds,
    limit,
  }: Parameters<ScheduleRepository["claimDue"]>[0]) {
    const claims: ClaimedSchedule[] = [];
    for (const { id } of [...this.records.values()]) {
      if (claims.length === limit) break;
      const device = await this.devices.findByDeviceId(
        this.records.get(id)!.deviceId,
      );
      const record = this.records.get(id)!;
      if (
        device?.status !== "active" ||
        record.claimId !== null ||
        record.nextAt === null ||
        record.nextAt > dueBefore ||
        (record.retryAt !== null && record.retryAt > now) ||
        !appIds.includes(record.appId)
      )
        continue;
      const claimId = randomUUID();
      this.records.set(id, { ...record, claimId, claimedAt: now });
      claims.push({ id, claimId });
    }
    return claims;
  }

  async confirmClaim(claim: ClaimedSchedule, dueBefore: string) {
    const deviceId = this.records.get(claim.id)?.deviceId;
    const device = deviceId && (await this.devices.findByDeviceId(deviceId));
    const record = this.records.get(claim.id);
    if (!record || record.claimId !== claim.claimId) return undefined;
    const fireAt = dueFire(record, dueBefore);
    if (!device || device.status !== "active" || fireAt === null) {
      this.records.set(claim.id, releaseClaim(record));
      return undefined;
    }
    return confirmed(record, claim.claimId, fireAt, pick(device));
  }

  async markSent(item: ConfirmedSchedule, now: string) {
    this.settle(item, (record) => recordSent(record, item.fireAt, now));
  }
  async markFailed(item: ConfirmedSchedule, now: string, errorCode: string) {
    this.settle(item, (record) =>
      recordFailure(record, item.fireAt, now, errorCode),
    );
  }

  async disableDevice(item: ConfirmedSchedule, now: string) {
    const device = await this.devices.findByDeviceId(item.deviceId);
    if (!device || !sameSubscription(device, item.subscription)) return false;
    await this.devices.deactivateAndCancelPending(item.deviceId, now);
    this.settle(item, releaseClaim);
    return true;
  }

  async recoverStaleClaims(before: string) {
    for (const [id, record] of this.records)
      if (record.claimedAt !== null && record.claimedAt < before)
        this.records.set(id, { ...record, claimId: null, claimedAt: null });
  }

  private settle(
    claim: ClaimedSchedule,
    change: (record: ScheduleRecord) => ScheduleRecord,
  ) {
    const record = this.records.get(claim.id);
    if (record?.claimId === claim.claimId)
      this.records.set(claim.id, change(record));
  }
}

interface ScheduleRow {
  id: string;
  app_id: string;
  device_id: string;
  revision: number;
  definition: ScheduleDefinition;
  floor_at: string;
  last_fire_at: string | null;
  next_at: string | null;
  claim_id: string | null;
  claimed_at: string | null;
  attempt_count: number;
  retry_at: string | null;
  last_error_code: string | null;
  created_at: string;
  updated_at: string;
}
const fromRow = (row: ScheduleRow): ScheduleRecord => ({
  id: row.id,
  appId: row.app_id,
  deviceId: row.device_id,
  revision: row.revision,
  definition: row.definition,
  floorAt: row.floor_at,
  lastFireAt: row.last_fire_at,
  nextAt: row.next_at,
  claimId: row.claim_id,
  claimedAt: row.claimed_at,
  attemptCount: row.attempt_count,
  retryAt: row.retry_at,
  lastErrorCode: row.last_error_code,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const values = (record: ScheduleRecord) => [
  record.id,
  record.appId,
  record.deviceId,
  record.revision,
  record.definition.status,
  JSON.stringify(record.definition),
  record.floorAt,
  record.lastFireAt,
  record.nextAt,
  record.claimId,
  record.claimedAt,
  record.attemptCount,
  record.retryAt,
  record.lastErrorCode,
  record.createdAt,
  record.updatedAt,
];

export class PgScheduleRepository implements ScheduleRepository {
  constructor(private readonly pool: Pool) {}

  async put(
    input: PutScheduleInput,
    allowCreation = true,
  ): Promise<PutScheduleResult> {
    for (;;) {
      const result = await this.transaction(async (client) => {
        const current = await this.lock(client, input.id);
        const decided = decidePut(current, input, allowCreation);
        if (!("record" in decided) || decided.kind === "replay") return decided;
        if (isActive(decided.record) && !isActive(current)) {
          const active = await client.query<{ count: string }>(
            "SELECT count(*) FROM notification_schedules WHERE device_id=$1 AND status='active'",
            [input.deviceId],
          );
          if (Number(active.rows[0]!.count) >= MAX_ACTIVE_SCHEDULES)
            return { kind: "too_many" as const };
        }
        if (current) await this.save(client, decided.record);
        else {
          const inserted = await client.query(
            `INSERT INTO notification_schedules
             (id, app_id, device_id, revision, status, definition, floor_at, last_fire_at, next_at,
              claim_id, claimed_at, attempt_count, retry_at, last_error_code, created_at, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
             ON CONFLICT (id) DO NOTHING`,
            values(decided.record),
          );
          // Another request created it first: judge again against that one.
          if (!inserted.rowCount) return undefined;
        }
        return decided;
      });
      if (result) return result;
    }
  }

  async find(deviceId: string, id: string) {
    const result = await this.pool.query<ScheduleRow>(
      "SELECT * FROM notification_schedules WHERE id=$1 AND device_id=$2",
      [id, deviceId],
    );
    return result.rows[0] && fromRow(result.rows[0]);
  }

  async claimDue({
    now,
    dueBefore,
    appIds,
    limit,
  }: Parameters<ScheduleRepository["claimDue"]>[0]) {
    const result = await this.pool.query<{ id: string; claim_id: string }>(
      `UPDATE notification_schedules
       SET claim_id=$5, claimed_at=$1
       WHERE id IN (
         SELECT schedule.id FROM notification_schedules schedule
         JOIN device_subscriptions device ON device.device_id=schedule.device_id
         WHERE device.status='active' AND schedule.claim_id IS NULL
           AND schedule.next_at <= $2
           AND (schedule.retry_at IS NULL OR schedule.retry_at <= $1)
           AND schedule.app_id = ANY($3::text[])
         ORDER BY schedule.next_at LIMIT $4
         FOR UPDATE OF schedule SKIP LOCKED
       ) RETURNING id, claim_id`,
      [now, dueBefore, appIds, limit, randomUUID()],
    );
    return result.rows.map((row) => ({ id: row.id, claimId: row.claim_id }));
  }

  async confirmClaim(claim: ClaimedSchedule, dueBefore: string) {
    return this.transaction(async (client) => {
      const record = await this.lock(client, claim.id);
      if (!record || record.claimId !== claim.claimId) return undefined;
      const device = (
        await client.query<PushSubscriptionRecord>(
          "SELECT endpoint, p256dh, auth FROM device_subscriptions WHERE device_id=$1 AND status='active'",
          [record.deviceId],
        )
      ).rows[0];
      const fireAt = dueFire(record, dueBefore);
      if (!device || fireAt === null) {
        await this.save(client, releaseClaim(record));
        return undefined;
      }
      return confirmed(record, claim.claimId, fireAt, pick(device));
    });
  }

  async markSent(item: ConfirmedSchedule, now: string) {
    await this.transaction((client) =>
      this.settle(client, item, (record) =>
        recordSent(record, item.fireAt, now),
      ),
    );
  }
  async markFailed(item: ConfirmedSchedule, now: string, errorCode: string) {
    await this.transaction((client) =>
      this.settle(client, item, (record) =>
        recordFailure(record, item.fireAt, now, errorCode),
      ),
    );
  }

  async disableDevice(item: ConfirmedSchedule, now: string, errorCode: string) {
    const { endpoint, p256dh, auth } = item.subscription;
    return this.transaction(async (client) => {
      const disabled = await client.query(
        `UPDATE device_subscriptions SET status='disabled', last_error_code=$1, updated_at=$2
         WHERE device_id=$3 AND endpoint=$4 AND p256dh=$5 AND auth=$6`,
        [errorCode, now, item.deviceId, endpoint, p256dh, auth],
      );
      if (!disabled.rowCount) return false;
      await client.query(
        "UPDATE reminder_jobs SET status='failed', claimed_at=NULL, last_error_code=$1, updated_at=$2 WHERE device_id=$3 AND status IN ('pending','claimed')",
        [errorCode, now, item.deviceId],
      );
      await this.settle(client, item, releaseClaim);
      return true;
    });
  }

  async recoverStaleClaims(before: string) {
    await this.pool.query(
      "UPDATE notification_schedules SET claim_id=NULL, claimed_at=NULL WHERE claimed_at < $1",
      [before],
    );
  }

  private async settle(
    client: PoolClient,
    claim: ClaimedSchedule,
    change: (record: ScheduleRecord) => ScheduleRecord,
  ) {
    const record = await this.lock(client, claim.id);
    if (record?.claimId === claim.claimId)
      await this.save(client, change(record));
  }

  private async lock(client: PoolClient, id: string) {
    const result = await client.query<ScheduleRow>(
      "SELECT * FROM notification_schedules WHERE id=$1 FOR UPDATE",
      [id],
    );
    return result.rows[0] && fromRow(result.rows[0]);
  }

  private async save(client: PoolClient, record: ScheduleRecord) {
    await client.query(
      `UPDATE notification_schedules SET app_id=$2, device_id=$3, revision=$4, status=$5,
         definition=$6, floor_at=$7, last_fire_at=$8, next_at=$9, claim_id=$10, claimed_at=$11,
         attempt_count=$12, retry_at=$13, last_error_code=$14, created_at=$15, updated_at=$16
       WHERE id=$1`,
      values(record),
    );
  }

  private async transaction<T>(
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

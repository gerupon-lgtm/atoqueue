import { randomUUID } from "node:crypto";
import type { ScheduleDefinition } from "@atoqueue/contracts";
import type { Pool, PoolClient } from "pg";
import { transaction } from "../db/transaction.js";
import type { PushSubscriptionRecord } from "../push/push-client.js";
import {
  createSchedule,
  replaceSchedule,
  retryAfter,
  stillWanted,
  takeFire,
  type PutScheduleInput,
  type ScheduleRecord,
} from "./schedule-state.js";

/** A technical ceiling, not a product limit. Stopped schedules are free. */
export const MAX_ACTIVE_SCHEDULES = 1_000;

export type PutScheduleResult =
  | { kind: "created" | "updated" | "replay"; record: ScheduleRecord }
  | {
      kind:
        "stale" | "missing" | "too_many" | "creation_refused" | "not_manager";
    };
export interface ClaimedDelivery {
  scheduleId: string;
  deviceId: string;
  claimId: string;
}
export interface ConfirmedDelivery extends ClaimedDelivery {
  appId: string;
  notificationKey: string;
  routeKey: string;
  fireAt: string;
  attemptCount: number;
  subscription: PushSubscriptionRecord;
}

interface ScheduleRow {
  id: string;
  app_id: string;
  space_id: string;
  revision: number;
  definition: ScheduleDefinition;
  floor_at: string;
  last_fire_at: string | null;
  next_at: string | null;
  created_at: string;
  updated_at: string;
}
const fromRow = (row: ScheduleRow): ScheduleRecord => ({
  id: row.id,
  appId: row.app_id,
  spaceId: row.space_id,
  revision: row.revision,
  definition: row.definition,
  floorAt: row.floor_at,
  lastFireAt: row.last_fire_at,
  nextAt: row.next_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const isActive = (record: ScheduleRecord | undefined) =>
  record?.definition.status === "active";

export class PgScheduleRepository {
  constructor(private readonly pool: Pool) {}

  async put(
    input: PutScheduleInput,
    allowCreation = true,
  ): Promise<PutScheduleResult> {
    for (;;) {
      const result = await transaction(this.pool, (client) =>
        this.tryPut(client, input, allowCreation),
      );
      if (result) return result;
    }
  }

  private async tryPut(
    client: PoolClient,
    input: PutScheduleInput,
    allowCreation: boolean,
  ): Promise<PutScheduleResult | undefined> {
    // Locked, so that a withdrawn approval cannot be overtaken by a change.
    const member = (
      await client.query<{ role: string; device_id: string | null }>(
        "SELECT role, device_id FROM notification_members WHERE id=$1 AND space_id=$2 FOR SHARE",
        [input.memberId, input.spaceId],
      )
    ).rows[0];
    if (member?.role !== "manager") return { kind: "not_manager" };
    const current = await this.lock(client, input.id);
    if (
      current &&
      (current.spaceId !== input.spaceId || current.appId !== input.appId)
    )
      return { kind: "missing" };
    // A stopped entry is always kept: a late registration must stay stale.
    if (!current && !allowCreation && input.definition.status === "active")
      return { kind: "creation_refused" };
    const next = current
      ? replaceSchedule(current, input)
      : createSchedule(input);
    if (next === "stale") return { kind: "stale" };
    if (next === "replay") return { kind: "replay", record: current! };
    if (isActive(next) && !isActive(current)) {
      const active = await client.query<{ count: string }>(
        "SELECT count(*) FROM notification_schedules WHERE space_id=$1 AND status='active'",
        [input.spaceId],
      );
      if (Number(active.rows[0]!.count) >= MAX_ACTIVE_SCHEDULES)
        return { kind: "too_many" };
    }
    if (current) {
      await this.save(client, next);
      return { kind: "updated", record: next };
    }
    // The device is kept only so that mvp-1.39.0 could still deliver to it.
    const inserted = await client.query(
      `INSERT INTO notification_schedules
       (id, app_id, space_id, device_id, revision, status, definition, floor_at, next_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
      [
        next.id,
        next.appId,
        next.spaceId,
        member.device_id,
        next.revision,
        next.definition.status,
        JSON.stringify(next.definition),
        next.floorAt,
        next.nextAt,
        next.createdAt,
        next.updatedAt,
      ],
    );
    // Another request created it first: judge again against that one.
    return inserted.rowCount ? { kind: "created", record: next } : undefined;
  }

  async find(spaceId: string, id: string): Promise<ScheduleRecord | undefined> {
    const result = await this.pool.query<ScheduleRow>(
      "SELECT * FROM notification_schedules WHERE id=$1 AND space_id=$2",
      [id, spaceId],
    );
    return result.rows[0] && fromRow(result.rows[0]);
  }

  /** Hands every due moment to the devices receiving now, in one step. */
  async fanOut(
    dueBefore: string,
    appIds: readonly string[],
    limit: number,
  ): Promise<number> {
    return transaction(this.pool, async (client) => {
      const due = await client.query<ScheduleRow>(
        `SELECT * FROM notification_schedules
         WHERE next_at <= $1 AND app_id = ANY($2::text[]) AND space_id IS NOT NULL
         ORDER BY next_at LIMIT $3 FOR UPDATE SKIP LOCKED`,
        [dueBefore, appIds, limit],
      );
      for (const row of due.rows) {
        const { fireAt, record } = takeFire(fromRow(row), dueBefore);
        await this.save(client, record);
        if (fireAt === null) continue;
        // An older moment still being retried is replaced by the newer one.
        await client.query(
          `INSERT INTO notification_deliveries (schedule_id, device_id, fire_at)
           SELECT $1, member.device_id, $2 FROM notification_members member
           JOIN device_subscriptions device ON device.device_id=member.device_id
           WHERE member.space_id=$3 AND device.status='active'
           ON CONFLICT (schedule_id, device_id) DO UPDATE SET fire_at=EXCLUDED.fire_at,
             claim_id=NULL, claimed_at=NULL, attempt_count=0, retry_at=NULL, last_error_code=NULL`,
          [record.id, fireAt, record.spaceId],
        );
      }
      return due.rows.length;
    });
  }

  async claimDeliveries(
    now: string,
    appIds: readonly string[],
    limit: number,
  ): Promise<ClaimedDelivery[]> {
    const claimId = randomUUID();
    const result = await this.pool.query<{
      schedule_id: string;
      device_id: string;
    }>(
      `UPDATE notification_deliveries SET claim_id=$1, claimed_at=$2
       WHERE (schedule_id, device_id) IN (
         SELECT delivery.schedule_id, delivery.device_id FROM notification_deliveries delivery
         JOIN notification_schedules schedule ON schedule.id=delivery.schedule_id
         WHERE delivery.claim_id IS NULL AND schedule.app_id = ANY($3::text[])
           AND (delivery.retry_at IS NULL OR delivery.retry_at <= $2)
         ORDER BY delivery.fire_at LIMIT $4 FOR UPDATE OF delivery SKIP LOCKED
       ) RETURNING schedule_id, device_id`,
      [claimId, now, appIds, limit],
    );
    return result.rows.map((row) => ({
      scheduleId: row.schedule_id,
      deviceId: row.device_id,
      claimId,
    }));
  }

  /**
   * Re-reads the answer, the membership and the subscription just before
   * sending; undefined means there is nothing left to send to this device.
   */
  async confirmClaim(
    claim: ClaimedDelivery,
  ): Promise<ConfirmedDelivery | undefined> {
    const row = (
      await this.pool.query<{
        app_id: string;
        definition: ScheduleDefinition;
        fire_at: string;
        attempt_count: number;
        receiving: boolean;
        endpoint: string;
        p256dh: string;
        auth: string;
      }>(
        `SELECT schedule.app_id, schedule.definition, delivery.fire_at, delivery.attempt_count,
           device.endpoint, device.p256dh, device.auth,
           device.status='active' AND EXISTS (
             SELECT 1 FROM notification_members member
             WHERE member.device_id=delivery.device_id AND member.space_id=schedule.space_id
           ) AS receiving
         FROM notification_deliveries delivery
         JOIN notification_schedules schedule ON schedule.id=delivery.schedule_id
         JOIN device_subscriptions device ON device.device_id=delivery.device_id
         WHERE delivery.schedule_id=$1 AND delivery.device_id=$2 AND delivery.claim_id=$3`,
        [claim.scheduleId, claim.deviceId, claim.claimId],
      )
    ).rows[0];
    if (!row) return undefined;
    if (!row.receiving || !stillWanted(row.definition, row.fire_at)) {
      await this.finish(claim);
      return undefined;
    }
    return {
      ...claim,
      appId: row.app_id,
      notificationKey: row.definition.notificationKey,
      routeKey: row.definition.routeKey,
      fireAt: row.fire_at,
      attemptCount: row.attempt_count,
      subscription: {
        endpoint: row.endpoint,
        p256dh: row.p256dh,
        auth: row.auth,
      },
    };
  }

  /** Sent, given up or no longer wanted. A recovered claim is left alone. */
  async finish(claim: ClaimedDelivery): Promise<void> {
    await this.pool.query(
      "DELETE FROM notification_deliveries WHERE schedule_id=$1 AND device_id=$2 AND claim_id=$3",
      [claim.scheduleId, claim.deviceId, claim.claimId],
    );
  }

  async markFailed(
    item: ConfirmedDelivery,
    now: string,
    errorCode: string,
  ): Promise<void> {
    const retryAt = retryAfter(item.attemptCount, now);
    if (retryAt === null) return this.finish(item);
    await this.pool.query(
      `UPDATE notification_deliveries SET claim_id=NULL, claimed_at=NULL,
         attempt_count=attempt_count+1, retry_at=$4, last_error_code=$5
       WHERE schedule_id=$1 AND device_id=$2 AND claim_id=$3`,
      [item.scheduleId, item.deviceId, item.claimId, retryAt, errorCode],
    );
  }

  /** False when the device has been given a new subscription meanwhile. */
  async disableDevice(
    item: ConfirmedDelivery,
    now: string,
    errorCode: string,
  ): Promise<boolean> {
    const { endpoint, p256dh, auth } = item.subscription;
    return transaction(this.pool, async (client) => {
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
      await client.query(
        "DELETE FROM notification_deliveries WHERE device_id=$1",
        [item.deviceId],
      );
      return true;
    });
  }

  async recoverStaleClaims(before: string): Promise<void> {
    await this.pool.query(
      "UPDATE notification_deliveries SET claim_id=NULL, claimed_at=NULL WHERE claimed_at < $1",
      [before],
    );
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
      `UPDATE notification_schedules SET revision=$2, status=$3, definition=$4,
         floor_at=$5, last_fire_at=$6, next_at=$7, updated_at=$8 WHERE id=$1`,
      [
        record.id,
        record.revision,
        record.definition.status,
        JSON.stringify(record.definition),
        record.floorAt,
        record.lastFireAt,
        record.nextAt,
        record.updatedAt,
      ],
    );
  }
}

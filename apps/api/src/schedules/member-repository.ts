import type { Pool, PoolClient } from "pg";
import { transaction } from "../db/transaction.js";

/** A technical ceiling for one group of linked devices. */
const MAX_MEMBERS = 20;

export type MemberRole = "manager" | "receiver";
export interface MemberRecord {
  id: string;
  appId: string;
  spaceId: string;
  role: MemberRole;
  secretHash: string;
  deviceId: string | null;
  requested: boolean;
  createdAt: string;
}
export interface NewMember {
  id: string;
  appId: string;
  secretHash: string;
  deviceId: string | null;
  now: string;
}

interface MemberRow {
  id: string;
  app_id: string;
  space_id: string;
  role: MemberRole;
  secret_hash: string;
  device_id: string | null;
  check_number: string | null;
  created_at: string;
}
const fromRow = (row: MemberRow): MemberRecord => ({
  id: row.id,
  appId: row.app_id,
  spaceId: row.space_id,
  role: row.role,
  secretHash: row.secret_hash,
  deviceId: row.device_id,
  requested: row.check_number !== null,
  createdAt: row.created_at,
});

export class PgMemberRepository {
  constructor(private readonly pool: Pool) {}

  async find(appId: string, id: string): Promise<MemberRecord | undefined> {
    const result = await this.pool.query<MemberRow>(
      "SELECT * FROM notification_members WHERE id=$1 AND app_id=$2",
      [id, appId],
    );
    return result.rows[0] && fromRow(result.rows[0]);
  }

  /** The member already bound to the device keeps its group and its role. */
  async createOrAdopt(
    input: NewMember & { spaceId: string; rotateSecret: boolean },
  ): Promise<MemberRecord> {
    return transaction(this.pool, async (client) => {
      const created = await client.query<MemberRow>(
        `INSERT INTO notification_members (id, app_id, space_id, role, secret_hash, device_id, created_at, updated_at)
         VALUES ($1,$2,$3,'manager',$4,$5,$6,$6) ON CONFLICT DO NOTHING RETURNING *`,
        [
          input.id,
          input.appId,
          input.spaceId,
          input.secretHash,
          input.deviceId,
          input.now,
        ],
      );
      if (created.rows[0]) return fromRow(created.rows[0]);
      const adopted = await client.query<MemberRow>(
        `UPDATE notification_members SET secret_hash=CASE WHEN $2 THEN $3 ELSE secret_hash END, updated_at=$4
         WHERE device_id=$1 RETURNING *`,
        [input.deviceId, input.rotateSecret, input.secretHash, input.now],
      );
      return fromRow(adopted.rows[0]!);
    });
  }

  /** One code per group: a new one replaces the previous one. */
  async issueCode(input: {
    memberId: string;
    appId: string;
    codeHash: string;
    expiresAt: string;
  }): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const issuer = await this.lockManager(client, input.memberId);
      if (!issuer) return false;
      await client.query(
        `INSERT INTO notification_link_codes (space_id, app_id, code_hash, expires_at)
         VALUES ($1,$2,$3,$4) ON CONFLICT (space_id) DO UPDATE
         SET code_hash=EXCLUDED.code_hash, expires_at=EXCLUDED.expires_at`,
        [issuer.spaceId, input.appId, input.codeHash, input.expiresAt],
      );
      return true;
    });
  }

  /** Deleting the code decides which one of several devices may use it. */
  async accept(
    input: NewMember & { codeHash: string },
  ): Promise<MemberRecord | undefined> {
    return transaction(this.pool, async (client) => {
      const code = await client.query<{ space_id: string }>(
        "DELETE FROM notification_link_codes WHERE app_id=$1 AND code_hash=$2 AND expires_at > $3 RETURNING space_id",
        [input.appId, input.codeHash, input.now],
      );
      const spaceId = code.rows[0]?.space_id;
      if (!spaceId) return undefined;
      const size = await client.query<{ count: string }>(
        "SELECT count(*) FROM notification_members WHERE space_id=$1",
        [spaceId],
      );
      if (Number(size.rows[0]!.count) >= MAX_MEMBERS) return undefined;
      await this.release(client, input.deviceId);
      const created = await client.query<MemberRow>(
        `INSERT INTO notification_members (id, app_id, space_id, role, secret_hash, device_id, created_at, updated_at)
         VALUES ($1,$2,$3,'receiver',$4,$5,$6,$6) RETURNING *`,
        [
          input.id,
          input.appId,
          spaceId,
          input.secretHash,
          input.deviceId,
          input.now,
        ],
      );
      return fromRow(created.rows[0]!);
    });
  }

  async setDevice(id: string, deviceId: string | null, now: string) {
    await transaction(this.pool, async (client) => {
      await this.release(client, deviceId);
      await client.query(
        "UPDATE notification_members SET device_id=$1, updated_at=$2 WHERE id=$3",
        [deviceId, now, id],
      );
    });
  }

  async requestManagement(id: string, checkNumber: string, now: string) {
    await this.pool.query(
      "UPDATE notification_members SET check_number=$1, updated_at=$2 WHERE id=$3 AND role='receiver'",
      [checkNumber, now, id],
    );
  }

  /** The group, or only the member itself while it is not a manager. */
  async list(
    member: MemberRecord,
  ): Promise<(MemberRecord & { receiving: boolean })[]> {
    const result = await this.pool.query<MemberRow & { receiving: boolean }>(
      `SELECT member.*, COALESCE(device.status='active', FALSE) AS receiving
       FROM notification_members member
       LEFT JOIN device_subscriptions device ON device.device_id=member.device_id
       WHERE member.space_id=$1 AND ($2 OR member.id=$3)
       ORDER BY member.created_at, member.id`,
      [member.spaceId, member.role === "manager", member.id],
    );
    return result.rows.map((row) => ({
      ...fromRow(row),
      receiving: row.receiving,
    }));
  }

  async setRole(input: {
    by: string;
    target: string;
    role: MemberRole;
    checkNumber: string | undefined;
    now: string;
  }): Promise<
    "done" | "not_manager" | "missing" | "mismatch" | "last_manager"
  > {
    return transaction(this.pool, async (client) => {
      const group = await this.lockGroup(client, input.by);
      if (group.actor?.role !== "manager") return "not_manager";
      const target = group.rows.find((row) => row.id === input.target);
      if (!target) return "missing";
      if (target.role === input.role) return "done";
      if (input.role === "receiver" && group.managers === 1)
        return "last_manager";
      const approved =
        input.role === "receiver" ||
        (target.check_number !== null &&
          target.check_number === input.checkNumber);
      // Even a wrong number ends the request, so it cannot be guessed.
      await client.query(
        "UPDATE notification_members SET role=$1, check_number=NULL, updated_at=$2 WHERE id=$3",
        [approved ? input.role : target.role, input.now, target.id],
      );
      return approved ? "done" : "mismatch";
    });
  }

  async remove(
    by: string,
    targetId: string,
  ): Promise<"done" | "not_manager" | "missing" | "last_manager"> {
    return transaction(this.pool, async (client) => {
      const group = await this.lockGroup(client, by);
      if (by !== targetId && group.actor?.role !== "manager")
        return "not_manager";
      const target = group.rows.find((row) => row.id === targetId);
      if (!target) return "missing";
      const alone = group.rows.length === 1;
      if (target.role === "manager" && group.managers === 1 && !alone)
        return "last_manager";
      await client.query("DELETE FROM notification_members WHERE id=$1", [
        targetId,
      ]);
      if (alone) {
        await client.query(
          "DELETE FROM notification_schedules WHERE space_id=$1",
          [target.space_id],
        );
        await client.query(
          "DELETE FROM notification_link_codes WHERE space_id=$1",
          [target.space_id],
        );
        await client.query(
          "DELETE FROM notification_recovery_codes WHERE space_id=$1",
          [target.space_id],
        );
      }
      return "done";
    });
  }

  /** Replaces the previous code; only the hash is ever stored. */
  async setRecoveryCode(input: {
    memberId: string;
    codeHash: string;
    now: string;
  }): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const manager = await this.lockManager(client, input.memberId);
      if (!manager) return false;
      await this.saveRecoveryCode(client, { ...manager, ...input });
      return true;
    });
  }

  async recoveryCodeAt(spaceId: string): Promise<string | null> {
    const result = await this.pool.query<{ created_at: string }>(
      "SELECT created_at FROM notification_recovery_codes WHERE space_id=$1",
      [spaceId],
    );
    return result.rows[0]?.created_at ?? null;
  }

  /** What a recovery would end, without ending it. */
  async previewRecovery(appId: string, codeHash: string) {
    const result = await this.pool.query<{
      members: number;
      receiving: number;
      schedules: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM notification_members member WHERE member.space_id=code.space_id) AS members,
         (SELECT count(*)::int FROM notification_members member
          JOIN device_subscriptions device ON device.device_id=member.device_id
          WHERE member.space_id=code.space_id AND device.status='active') AS receiving,
         (SELECT count(*)::int FROM notification_schedules schedule
          WHERE schedule.space_id=code.space_id AND schedule.status='active') AS schedules
       FROM notification_recovery_codes code WHERE code.app_id=$1 AND code.code_hash=$2`,
      [appId, codeHash],
    );
    return result.rows[0];
  }

  /**
   * Ends the old group as a whole and starts an empty one with one manager.
   * The old schedules are deleted, not moved: their contents are only known
   * to the ledger, which registers them again once its owner has checked it.
   */
  async recover(
    input: NewMember & { spaceId: string; codeHash: string; newHash: string },
  ): Promise<MemberRecord | undefined> {
    return transaction(this.pool, async (client) => {
      const code = await client.query<{ space_id: string }>(
        "SELECT space_id FROM notification_recovery_codes WHERE app_id=$1 AND code_hash=$2",
        [input.appId, input.codeHash],
      );
      const old = code.rows[0]?.space_id;
      if (!old) return undefined;
      // Waits for changes under way; later ones find no member any more.
      await client.query(
        "SELECT 1 FROM notification_members WHERE space_id=$1 ORDER BY id FOR UPDATE",
        [old],
      );
      const used = await client.query(
        "DELETE FROM notification_recovery_codes WHERE space_id=$1 AND code_hash=$2",
        [old, input.codeHash],
      );
      if (!used.rowCount) return undefined;
      // The link code goes first, so that nobody can still join afterwards.
      await client.query(
        "DELETE FROM notification_link_codes WHERE space_id=$1",
        [old],
      );
      const members = await client.query<{ device_id: string | null }>(
        "DELETE FROM notification_members WHERE space_id=$1 RETURNING device_id",
        [old],
      );
      const devices = members.rows
        .map((row) => row.device_id)
        .filter((id) => id !== null && id !== input.deviceId);
      await client.query(
        "UPDATE device_subscriptions SET status='disabled', updated_at=$1 WHERE device_id=ANY($2::text[])",
        [input.now, devices],
      );
      await client.query(
        "UPDATE reminder_jobs SET status='cancelled', updated_at=$1 WHERE device_id=ANY($2::text[]) AND status IN ('pending','claimed')",
        [input.now, devices],
      );
      await client.query(
        "DELETE FROM notification_schedules WHERE space_id=$1",
        [old],
      );
      await this.release(client, input.deviceId);
      const created = await client.query<MemberRow>(
        `INSERT INTO notification_members (id, app_id, space_id, role, secret_hash, device_id, created_at, updated_at)
         VALUES ($1,$2,$3,'manager',$4,$5,$6,$6) RETURNING *`,
        [
          input.id,
          input.appId,
          input.spaceId,
          input.secretHash,
          input.deviceId,
          input.now,
        ],
      );
      await this.saveRecoveryCode(client, {
        spaceId: input.spaceId,
        appId: input.appId,
        codeHash: input.newHash,
        now: input.now,
      });
      return fromRow(created.rows[0]!);
    });
  }

  /** The member made by the same recovery before its reply was lost. */
  async findRecovered(
    appId: string,
    id: string,
    newHash: string,
  ): Promise<MemberRecord | undefined> {
    const result = await this.pool.query<MemberRow>(
      `SELECT member.* FROM notification_members member
       JOIN notification_recovery_codes code ON code.space_id=member.space_id
       WHERE member.id=$1 AND member.app_id=$2 AND code.code_hash=$3`,
      [id, appId, newHash],
    );
    return result.rows[0] && fromRow(result.rows[0]);
  }

  private async saveRecoveryCode(
    client: PoolClient,
    input: { spaceId: string; appId: string; codeHash: string; now: string },
  ) {
    await client.query(
      `INSERT INTO notification_recovery_codes (space_id, app_id, code_hash, created_at)
       VALUES ($1,$2,$3,$4) ON CONFLICT (space_id) DO UPDATE
       SET code_hash=EXCLUDED.code_hash,
         created_at=CASE WHEN notification_recovery_codes.code_hash=EXCLUDED.code_hash
           THEN notification_recovery_codes.created_at ELSE EXCLUDED.created_at END`,
      [input.spaceId, input.appId, input.codeHash, input.now],
    );
  }

  private async lockManager(client: PoolClient, id: string) {
    const result = await client.query<MemberRow>(
      "SELECT * FROM notification_members WHERE id=$1 AND role='manager' FOR SHARE",
      [id],
    );
    return result.rows[0] && fromRow(result.rows[0]);
  }

  /** The whole group is locked in one order: two managers cannot both leave. */
  private async lockGroup(client: PoolClient, memberId: string) {
    const { rows } = await client.query<MemberRow>(
      `SELECT * FROM notification_members
       WHERE space_id=(SELECT space_id FROM notification_members WHERE id=$1)
       ORDER BY id FOR UPDATE`,
      [memberId],
    );
    return {
      rows,
      actor: rows.find((row) => row.id === memberId),
      managers: rows.filter((row) => row.role === "manager").length,
    };
  }

  private async release(client: PoolClient, deviceId: string | null) {
    if (deviceId !== null)
      await client.query(
        "UPDATE notification_members SET device_id=NULL WHERE device_id=$1",
        [deviceId],
      );
  }
}

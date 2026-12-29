import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll } from "vitest";
import { applyInitialMigration } from "../db/migrate.js";
import { PgDeviceRepository } from "../devices/device-repository.js";
import { PgMemberRepository } from "./member-repository.js";
import { PgScheduleRepository } from "./schedule-repository.js";

/** An own schema in a local PostgreSQL; undefined where none is configured. */
export function scheduleDatabase() {
  const connectionString = process.env.ATOQUEUE_TEST_DATABASE_URL;
  if (!connectionString) return undefined;
  if (!["127.0.0.1", "localhost"].includes(new URL(connectionString).hostname))
    throw new Error("Only a local test database is allowed.");
  const schema = `schedules_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({
    connectionString,
    options: `-c search_path=${schema}`,
  });
  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await applyInitialMigration(pool);
    await applyInitialMigration(pool);
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  });
  return {
    pool,
    open: async () => {
      await pool.query("TRUNCATE device_subscriptions CASCADE");
      await pool.query(
        "TRUNCATE notification_members, notification_link_codes, notification_recovery_codes, notification_schedules CASCADE",
      );
      return {
        devices: new PgDeviceRepository(pool),
        members: new PgMemberRepository(pool),
        schedules: new PgScheduleRepository(pool),
      };
    },
  };
}

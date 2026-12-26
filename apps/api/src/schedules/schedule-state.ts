import { isDeepStrictEqual } from "node:util";
import type { ScheduleDefinition } from "@atoqueue/contracts";
import { latestFire, nextFire } from "./plan.js";

const RETRY_MINUTES = [5, 15, 60] as const;

export interface ScheduleRecord {
  id: string;
  appId: string;
  deviceId: string;
  revision: number;
  definition: ScheduleDefinition;
  /** Nothing planned at or before this moment is sent any more. */
  floorAt: string;
  /** The newest planned moment already sent or given up. */
  lastFireAt: string | null;
  nextAt: string | null;
  claimId: string | null;
  claimedAt: string | null;
  attemptCount: number;
  retryAt: string | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PutScheduleInput {
  id: string;
  appId: string;
  deviceId: string;
  revision: number;
  definition: ScheduleDefinition;
  now: string;
}

const iso = (time: number | null) =>
  time === null ? null : new Date(time).toISOString();
const handledUntil = (record: ScheduleRecord) =>
  Math.max(
    Date.parse(record.floorAt),
    record.lastFireAt === null ? -Infinity : Date.parse(record.lastFireAt),
  );
const replan = (record: ScheduleRecord): ScheduleRecord => ({
  ...record,
  nextAt: iso(nextFire(record.definition, handledUntil(record))),
});

export function createSchedule(input: PutScheduleInput): ScheduleRecord {
  const { now, ...rest } = input;
  return replan({
    ...rest,
    floorAt: now,
    lastFireAt: null,
    nextAt: null,
    claimId: null,
    claimedAt: null,
    attemptCount: 0,
    retryAt: null,
    lastErrorCode: null,
    createdAt: now,
    updatedAt: now,
  });
}

/** Only answers were added, so a notice still waiting to be sent stays due. */
function onlyAnswered(before: ScheduleDefinition, after: ScheduleDefinition) {
  const answered = new Set(after.resolved);
  return (
    before.resolved.every((key) => answered.has(key)) &&
    isDeepStrictEqual({ ...before, resolved: [] }, { ...after, resolved: [] })
  );
}

/**
 * The newest revision wins whatever the arrival order. A delivery in flight
 * keeps its claim, so the same occurrence cannot be selected a second time.
 */
export function replaceSchedule(
  current: ScheduleRecord,
  input: PutScheduleInput,
): ScheduleRecord | "replay" | "stale" {
  if (input.revision < current.revision) return "stale";
  if (input.revision === current.revision)
    return isDeepStrictEqual(input.definition, current.definition)
      ? "replay"
      : "stale";
  return replan({
    ...current,
    revision: input.revision,
    definition: input.definition,
    floorAt: onlyAnswered(current.definition, input.definition)
      ? current.floorAt
      : input.now,
    attemptCount: 0,
    retryAt: null,
    updatedAt: input.now,
  });
}

/** What the current definition wants sent now, whatever was selected before. */
export const dueFire = (record: ScheduleRecord, dueBefore: string) =>
  iso(
    latestFire(record.definition, handledUntil(record), Date.parse(dueBefore)),
  );

export const releaseClaim = (record: ScheduleRecord): ScheduleRecord =>
  replan({ ...record, claimId: null, claimedAt: null });

export function recordSent(
  record: ScheduleRecord,
  fireAt: string,
  now: string,
  errorCode: string | null = null,
): ScheduleRecord {
  return releaseClaim({
    ...record,
    lastFireAt: fireAt,
    attemptCount: 0,
    retryAt: null,
    lastErrorCode: errorCode,
    updatedAt: now,
  });
}

/** After the last retry only this occurrence is given up. */
export function recordFailure(
  record: ScheduleRecord,
  fireAt: string,
  now: string,
  errorCode: string,
): ScheduleRecord {
  const minutes = RETRY_MINUTES[record.attemptCount];
  if (minutes === undefined) return recordSent(record, fireAt, now, errorCode);
  return releaseClaim({
    ...record,
    attemptCount: record.attemptCount + 1,
    retryAt: new Date(Date.parse(now) + minutes * 60_000).toISOString(),
    lastErrorCode: errorCode,
    updatedAt: now,
  });
}

import { isDeepStrictEqual } from "node:util";
import type { ScheduleDefinition } from "@atoqueue/contracts";
import { latestFire, nextFire } from "./plan.js";

const RETRY_MINUTES = [5, 15, 60] as const;

export interface ScheduleRecord {
  id: string;
  appId: string;
  spaceId: string;
  revision: number;
  definition: ScheduleDefinition;
  /** Nothing planned at or before this moment is sent any more. */
  floorAt: string;
  /** The newest planned moment already handed to the receiving devices. */
  lastFireAt: string | null;
  nextAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PutScheduleInput {
  id: string;
  appId: string;
  spaceId: string;
  memberId: string;
  revision: number;
  /** The stored revision this change was made on; absent in old clients. */
  base?: number | undefined;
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

export const createSchedule = (input: PutScheduleInput): ScheduleRecord =>
  replan({
    id: input.id,
    appId: input.appId,
    spaceId: input.spaceId,
    revision: input.revision,
    definition: input.definition,
    floorAt: input.now,
    lastFireAt: null,
    nextAt: null,
    createdAt: input.now,
    updatedAt: input.now,
  });

/** Only answers were added, so a notice still waiting to be sent stays due. */
function onlyAnswered(before: ScheduleDefinition, after: ScheduleDefinition) {
  const answered = new Set(after.resolved);
  return (
    before.resolved.every((key) => answered.has(key)) &&
    isDeepStrictEqual({ ...before, resolved: [] }, { ...after, resolved: [] })
  );
}

/** The newest revision wins, but never over a change its author had not seen. */
export function replaceSchedule(
  current: ScheduleRecord,
  input: PutScheduleInput,
): ScheduleRecord | "replay" | "stale" {
  if (input.revision < current.revision) return "stale";
  if (input.revision === current.revision)
    return isDeepStrictEqual(input.definition, current.definition)
      ? "replay"
      : "stale";
  if (input.base !== undefined && input.base !== current.revision)
    return "stale";
  return replan({
    ...current,
    revision: input.revision,
    definition: input.definition,
    floorAt: onlyAnswered(current.definition, input.definition)
      ? current.floorAt
      : input.now,
    updatedAt: input.now,
  });
}

/** Takes the newest due moment; everything missed before it is merged. */
export function takeFire(record: ScheduleRecord, dueBefore: string) {
  const fireAt = iso(
    latestFire(record.definition, handledUntil(record), Date.parse(dueBefore)),
  );
  return {
    fireAt,
    record: replan(
      fireAt === null ? record : { ...record, lastFireAt: fireAt },
    ),
  };
}

/** Whether a moment handed out earlier is still wanted by today's definition. */
export function stillWanted(definition: ScheduleDefinition, fireAt: string) {
  const fire = Date.parse(fireAt);
  return latestFire(definition, fire - 1, fire) === fire;
}

/** Null after the last retry: only this one delivery is given up. */
export function retryAfter(attemptCount: number, now: string): string | null {
  const minutes = RETRY_MINUTES[attemptCount];
  return minutes === undefined
    ? null
    : new Date(Date.parse(now) + minutes * 60_000).toISOString();
}

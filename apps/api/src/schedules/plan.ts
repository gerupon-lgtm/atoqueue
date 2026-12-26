import type { ScheduleDefinition } from "@atoqueue/contracts";
import {
  addDays,
  dayInMonth,
  instant,
  monthAt,
  monthIndex,
  shiftDate,
} from "./calendar.js";

const DAY = 86_400_000;
interface Occurrence {
  key: string;
  date: string;
  resolved: boolean;
}

/** The open period decides whether anything may be sent at all. */
const openFrom = (definition: ScheduleDefinition): string | null => {
  const last = definition.periods.at(-1)!;
  return definition.status === "active" && last.to === null ? last.from : null;
};

/**
 * Payments that fell due while the notification was switched off do not count.
 * A month end is always derived from the original day, never the previous one.
 */
function* occurrences(definition: ScheduleDefinition): Generator<Occurrence> {
  const { rule } = definition;
  const resolved = new Set<string>(definition.resolved);
  if (rule.type === "once") {
    yield { key: "once", date: rule.date, resolved: resolved.has("once") };
    return;
  }
  const until = monthIndex(rule.until ?? "2999-12");
  for (
    let index = monthIndex(rule.start);
    index <= until;
    index += rule.everyMonths
  ) {
    const key = monthAt(index);
    const date = shiftDate(dayInMonth(key, rule.day), rule.shift);
    if (
      definition.periods.some(
        ({ from, to }) => from <= date && (to === null || date < to),
      )
    )
      yield { key, date, resolved: resolved.has(key) };
  }
}

/**
 * Regular notices strictly after `after`: lead days, the due day, and repeats
 * counted from the newest due date. Yielded per occurrence, not globally sorted.
 */
function* segments(definition: ScheduleDefinition) {
  const lead = Math.max(0, ...definition.leadDays);
  let current: Occurrence | undefined;
  let pending = false;
  for (const next of occurrences(definition)) {
    if (current) yield segment(definition, current, pending, next);
    pending ||= !next.resolved;
    current = next;
  }
  if (current) yield segment(definition, current, pending, undefined);

  function segment(
    { time, leadDays }: ScheduleDefinition,
    occurrence: Occurrence,
    unresolved: boolean,
    next: Occurrence | undefined,
  ) {
    const due = instant(occurrence.date, time);
    return {
      earliest: due - lead * DAY,
      due,
      points: occurrence.resolved
        ? []
        : [
            ...leadDays.map((days) =>
              instant(addDays(occurrence.date, -days), time),
            ),
            due,
          ],
      repeats: unresolved,
      end: next ? instant(next.date, time) : Infinity,
    };
  }
}

function holdPoint(definition: ScheduleDefinition): number | null {
  if (definition.holdUntil === null) return null;
  const hold = Date.parse(definition.holdUntil);
  for (const part of segments(definition)) {
    if (part.earliest > hold) return null;
    if (part.points.length > 0) return hold;
  }
  return null;
}

const floorFor = (definition: ScheduleDefinition, after: number) => {
  const from = openFrom(definition);
  return from === null
    ? null
    : Math.max(
        after,
        instant(from, "00:00") - 1,
        definition.holdUntil === null
          ? -Infinity
          : Date.parse(definition.holdUntil),
      );
};

/** The first notice after `after`, or null when nothing remains to send. */
export function nextFire(
  definition: ScheduleDefinition,
  after: number,
): number | null {
  const floor = floorFor(definition, after);
  if (floor === null) return null;
  const hold = holdPoint(definition);
  if (hold !== null && hold > after) return hold;
  const step = definition.repeatDays === null ? 0 : definition.repeatDays * DAY;
  let best = Infinity;
  let idle = 0;
  for (const part of segments(definition)) {
    if (part.earliest >= best) break;
    for (const point of part.points)
      if (point > floor) best = Math.min(best, point);
    if (step && part.repeats) {
      const count = Math.max(1, Math.floor((floor - part.due) / step) + 1);
      const repeat = part.due + count * step;
      if (repeat < part.end) best = Math.min(best, repeat);
    }
    // Every future month may already be resolved; the list itself is bounded.
    if (part.due > floor && ++idle > definition.resolved.length + 1) break;
  }
  return best === Infinity ? null : best;
}

/** One notice stands for everything missed in (`after`, `until`]. */
export function latestFire(
  definition: ScheduleDefinition,
  after: number,
  until: number,
): number | null {
  const floor = floorFor(definition, after);
  if (floor === null) return null;
  const hold = holdPoint(definition);
  let best = hold !== null && hold > after && hold <= until ? hold : -Infinity;
  const step = definition.repeatDays === null ? 0 : definition.repeatDays * DAY;
  for (const part of segments(definition)) {
    if (part.earliest > until) break;
    for (const point of part.points)
      if (point > floor && point <= until) best = Math.max(best, point);
    if (step && part.repeats) {
      const limit = Math.min(until, part.end - 1);
      const repeat = part.due + Math.floor((limit - part.due) / step) * step;
      if (repeat > part.due && repeat > floor) best = Math.max(best, repeat);
    }
  }
  return best === -Infinity ? null : best;
}

/** Whether something already due is still waiting for an answer. */
export function hasUnresolved(
  definition: ScheduleDefinition,
  at: number,
): boolean {
  if (openFrom(definition) === null) return false;
  for (const part of segments(definition)) {
    if (part.earliest > at) return false;
    if (part.points.length > 0) return true;
  }
  return false;
}

import { describe, expect, it } from "vitest";
import type { ScheduleDefinition } from "@atoqueue/contracts";
import { latestFire, nextFire } from "./plan.js";

const deadline: ScheduleDefinition = {
  status: "active",
  notificationKey: "review_due",
  routeKey: "review",
  time: "09:00",
  rule: { type: "once", date: "2027-02-16" },
  leadDays: [7],
  repeatDays: 3,
  periods: [{ from: "2027-01-01", to: null }],
  resolved: [],
  holdUntil: null,
};
const payment: ScheduleDefinition = {
  ...deadline,
  rule: {
    type: "monthly",
    start: "2027-01",
    until: null,
    everyMonths: 1,
    day: 10,
    shift: "none",
  },
  leadDays: [],
};
const at = (day: string, time = "09:00") =>
  Date.parse(`2027-${day}T${time}:00+09:00`);
const show = (value: number | null) =>
  value === null
    ? null
    : new Date(value + 9 * 3_600_000).toISOString().slice(5, 16);
function fires(
  definition: ScheduleDefinition,
  after: string,
  until: string,
): (string | null)[] {
  const result: (string | null)[] = [];
  let cursor = at(after, "00:00");
  for (;;) {
    const next = nextFire(definition, cursor);
    if (next === null || next > at(until, "23:59")) return result;
    result.push(show(next)!.slice(0, 5));
    cursor = next;
  }
}

describe("F-022 deadline schedule", () => {
  it("P05 notifies before, on and every three days after the deadline", () => {
    expect(fires(deadline, "01-01", "03-03")).toEqual([
      "02-09",
      "02-16",
      "02-19",
      "02-22",
      "02-25",
      "02-28",
      "03-03",
    ]);
  });
  it("P18 merges an outage into one notification and keeps the original cadence", () => {
    const merged = latestFire(deadline, at("02-09"), at("02-23", "10:00"));
    expect(show(merged)).toBe("02-22T09:00");
    expect(show(nextFire(deadline, merged!))).toBe("02-25T09:00");
  });
  it("P17 finds the 09:00 notice only from five minutes before", () => {
    const lead = 5 * 60_000;
    expect(
      latestFire(deadline, at("02-09"), at("02-16", "08:54") + lead),
    ).toBeNull();
    expect(
      show(latestFire(deadline, at("02-09"), at("02-16", "08:55") + lead)),
    ).toBe("02-16T09:00");
    expect(
      latestFire(deadline, at("02-16"), at("02-16", "09:00") + lead),
    ).toBeNull();
  });
  it("P06 a hold silences earlier notices, fires at its own time, then resumes the cadence", () => {
    const held = {
      ...deadline,
      holdUntil: new Date(at("02-20", "13:30")).toISOString(),
    };
    expect(show(nextFire(held, at("02-16")))).toBe("02-20T13:30");
    expect(show(nextFire(held, at("02-20", "13:30")))).toBe("02-22T09:00");
  });
  it("P06 stops once resolved, stopped or switched off", () => {
    expect(nextFire({ ...deadline, resolved: ["once"] }, 0)).toBeNull();
    expect(nextFire({ ...deadline, status: "stopped" }, 0)).toBeNull();
    expect(
      nextFire(
        { ...deadline, periods: [{ from: "2027-01-01", to: "2027-02-01" }] },
        0,
      ),
    ).toBeNull();
  });
  it("sends once only when there is no repeat", () => {
    expect(fires({ ...deadline, repeatDays: null }, "01-01", "12-31")).toEqual([
      "02-09",
      "02-16",
    ]);
  });
});

describe("F-022 payment schedule", () => {
  it.each([
    ["nothing resolved", [], ["02-09", "02-10", "02-13", "02-16", "02-19"]],
    ["January resolved", ["2027-01"], ["02-10", "02-13", "02-16", "02-19"]],
    ["February resolved", ["2027-02"], ["02-09", "02-13", "02-16", "02-19"]],
    ["both resolved", ["2027-01", "2027-02"], []],
  ])(
    "P20 bundles unresolved months from the newest due date: %s",
    (_, resolved, expected) => {
      expect(fires({ ...payment, resolved }, "02-07", "02-19")).toEqual(
        expected,
      );
    },
  );
  it("P20 keeps the March rule after both months are resolved", () => {
    expect(
      show(
        nextFire({ ...payment, resolved: ["2027-01", "2027-02"] }, at("02-12")),
      ),
    ).toBe("03-10T09:00");
  });
  it("P21 a new due date during an outage restarts the cadence", () => {
    const merged = latestFire(payment, at("02-08"), at("02-14", "10:00"));
    expect(show(merged)).toBe("02-13T09:00");
    expect(show(nextFire(payment, merged!))).toBe("02-16T09:00");
  });
  it("P14 switching off stops old reminders and switching on keeps the old cadence", () => {
    const rule = { ...payment.rule, start: "2027-03" } as typeof payment.rule;
    const off = {
      ...payment,
      rule,
      periods: [{ from: "2027-03-01", to: "2027-03-15" }],
    };
    expect(nextFire(off, at("03-15"))).toBeNull();
    const on = {
      ...off,
      periods: [...off.periods, { from: "2027-03-20", to: null }],
    };
    expect(show(nextFire(on, at("03-20", "00:00")))).toBe("03-22T09:00");
  });
  it("P14 a payment that fell due while switched off never returns", () => {
    const on = {
      ...payment,
      periods: [{ from: "2027-03-15", to: null }],
    };
    expect(show(nextFire(on, at("03-15", "00:00")))).toBe("04-10T09:00");
  });
  it.each([
    [31, ["01-31", "02-28", "03-31"]],
    [30, ["01-30", "02-28", "03-30"]],
    ["last", ["01-31", "02-28", "03-31"]],
  ] as const)(
    "P19 keeps day %s without depending on a shortened month",
    (day, expected) => {
      const definition = {
        ...payment,
        rule: { ...payment.rule, day } as typeof payment.rule,
        repeatDays: null,
      };
      expect(fires(definition, "01-01", "03-31")).toEqual(expected);
    },
  );
  it("P14 moves a payment over weekends and holidays, across a month end", () => {
    const shifted = (day: number | "last", shift: "before" | "after") => ({
      ...payment,
      rule: { ...payment.rule, day, shift } as typeof payment.rule,
      repeatDays: null,
    });
    expect(fires(shifted("last", "after"), "01-01", "02-27")).toEqual([
      "02-01",
    ]);
    expect(fires(shifted("last", "before"), "01-01", "02-27")).toEqual([
      "01-29",
      "02-26",
    ]);
    // 2027-03-20 is a Saturday followed by a holiday and its substitute.
    expect(fires(shifted(20, "after"), "03-01", "03-31")).toEqual(["03-23"]);
  });
  it("P14 returns to 29 February in a leap year", () => {
    const definition = {
      ...payment,
      rule: {
        ...payment.rule,
        start: "2027-02",
        everyMonths: 12,
        day: 29,
      } as typeof payment.rule,
      repeatDays: null,
    };
    const first = nextFire(definition, 0)!;
    expect(show(first)).toBe("02-28T09:00");
    expect(new Date(nextFire(definition, first)!).toISOString()).toBe(
      "2028-02-29T00:00:00.000Z",
    );
  });
  it("ends after the last month while an unresolved payment keeps repeating", () => {
    const rule = { ...payment.rule, until: "2027-01" } as typeof payment.rule;
    expect(nextFire({ ...payment, rule, resolved: ["2027-01"] }, 0)).toBeNull();
    expect(show(nextFire({ ...payment, rule }, at("02-09")))).toBe(
      "02-12T09:00",
    );
  });
});

it("F-022 merges exactly the notices it would have sent one by one", () => {
  let seed = 20261226;
  const random = (max: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >>> 8) % max;
  };
  const pick = <T>(items: readonly T[]): T => items[random(items.length)]!;
  for (let round = 0; round < 3000; round += 1) {
    const definition: ScheduleDefinition = {
      ...payment,
      time: pick(["00:00", "09:00", "23:59"]),
      rule: pick([
        { type: "once", date: `2027-0${1 + random(9)}-15` },
        {
          type: "monthly",
          start: `2026-0${1 + random(9)}`,
          until: pick([null, "2027-06"]),
          everyMonths: 1 + random(4),
          day: pick([1, 15, 29, 30, 31, "last"] as const),
          shift: pick(["none", "before", "after"] as const),
        },
      ] as const),
      leadDays: pick([[], [7], [1, 14], [40]]),
      repeatDays: pick([null, 1, 3, 10, 45]),
      periods: pick([
        [{ from: "2026-01-01", to: null }],
        [
          { from: "2026-01-01", to: "2027-01-20" },
          { from: "2027-02-25", to: null },
        ],
      ]),
      resolved: pick([[], ["once"], ["2027-01"], ["2026-11", "2027-02"]]),
      holdUntil: pick([null, null, "2027-02-03T04:05:00.000Z"]),
    };
    const after = at("01-01") + random(120) * 86_400_000 + random(86_400_000);
    const until = after + random(60) * 86_400_000;
    let last: number | null = null;
    let cursor = after;
    for (;;) {
      const next = nextFire(definition, cursor);
      if (next === null || next > until) break;
      expect(next).toBeGreaterThan(cursor);
      last = cursor = next;
    }
    expect(
      latestFire(definition, after, until),
      JSON.stringify(definition),
    ).toBe(last);
  }
});

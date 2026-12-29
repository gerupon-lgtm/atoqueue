import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { InMemoryReminderRepository } from "../reminders/reminder-repository.js";
import { ReminderDispatcher } from "./reminder-dispatcher.js";

const FIVE_MINUTES = 5 * 60_000;

function setup(
  scheduledAt: string,
  repeatCadence: "daily" | "weekly" | "monthly" | null = "daily",
) {
  const repository = new InMemoryReminderRepository();
  const id = randomUUID();
  repository.seedDevice({
    deviceId: "device",
    status: "active",
    subscription: {
      endpoint: "https://push.example/test",
      p256dh: "p",
      auth: "a",
    },
  });
  repository.seed({
    id,
    deviceId: "device",
    scheduledAt,
    notificationType: "task_review",
    repeatCadence,
    status: "pending",
    attemptCount: 0,
    claimedAt: null,
  });
  return { repository, id };
}

it.each([
  ["daily", "2026-01-02T00:00:00.000Z", "2026-01-10T00:00:00.000Z"],
  ["weekly", "2025-12-19T00:00:00.000Z", "2026-01-16T00:00:00.000Z"],
  ["monthly", "2025-10-31T00:00:00.000Z", "2026-01-30T00:00:00.000Z"],
] as const)(
  "F-014 sends an overdue %s repeat once after an outage and returns to its schedule",
  async (cadence, scheduledAt, next) => {
    const { repository, id } = setup(scheduledAt, cadence);
    let now = Date.parse("2026-01-09T03:00:00.000Z");
    let sends = 0;
    const dispatcher = new ReminderDispatcher(
      repository,
      {
        send: async () => {
          sends += 1;
          return { statusCode: 201 };
        },
      },
      () => new Date(now),
      300,
    );
    for (let poll = 0; poll < 24; poll += 1) {
      await dispatcher.dispatchDue();
      now += FIVE_MINUTES;
    }
    expect(sends).toBe(1);
    expect(repository.get(id)?.scheduledAt).toBe(next);
  },
);

it("F-014 does not send again when recovery overlaps the delivery lead", async () => {
  const { repository, id } = setup("2026-01-02T00:00:00.000Z");
  let now = Date.parse("2026-01-08T23:57:00.000Z");
  let sends = 0;
  const dispatcher = new ReminderDispatcher(
    repository,
    {
      send: async () => {
        sends += 1;
        return { statusCode: 201 };
      },
    },
    () => new Date(now),
    300,
  );
  await dispatcher.dispatchDue();
  now += FIVE_MINUTES;
  await dispatcher.dispatchDue();
  expect(sends).toBe(1);
  expect(repository.get(id)?.scheduledAt).toBe("2026-01-10T00:00:00.000Z");
});

it("F-014 keeps the next occurrence unchanged when delivery is on time", async () => {
  const { repository, id } = setup("2026-01-02T00:00:00.000Z");
  await new ReminderDispatcher(
    repository,
    { send: async () => ({ statusCode: 201 }) },
    () => new Date("2026-01-01T23:56:00.000Z"),
    300,
  ).dispatchDue();
  expect(repository.get(id)?.scheduledAt).toBe("2026-01-03T00:00:00.000Z");
});

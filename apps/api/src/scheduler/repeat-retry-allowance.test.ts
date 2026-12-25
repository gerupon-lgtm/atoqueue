import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { InMemoryReminderRepository } from "../reminders/reminder-repository.js";
import { ReminderDispatcher } from "./reminder-dispatcher.js";

const FIVE_MINUTES = 5 * 60_000;

function setup(scheduledAt: string) {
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
    repeatCadence: "daily",
    status: "pending",
    attemptCount: 0,
    claimedAt: null,
  });
  return { repository, id };
}

it("F-014 gives every repeated occurrence its own retry allowance", async () => {
  const { repository, id } = setup("2026-01-01T00:00:00.000Z");
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const dispatcher = new ReminderDispatcher(
    repository,
    {
      // Every day fails once, then succeeds on the retry.
      send: async () => ({
        statusCode: repository.get(id)?.repeatAnchorAt ? 201 : 503,
      }),
    },
    () => new Date(now),
  );
  while (now < Date.parse("2026-01-08T00:00:00.000Z")) {
    await dispatcher.dispatchDue();
    now += FIVE_MINUTES;
  }
  expect(repository.get(id)).toMatchObject({
    status: "pending",
    attemptCount: 0,
    scheduledAt: "2026-01-08T00:00:00.000Z",
  });
});

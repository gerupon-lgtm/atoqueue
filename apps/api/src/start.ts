import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { loadConfig } from "./config.js";
import { PgReminderRepository } from "./reminders/reminder-repository.js";
import { ApplicationPushClient } from "./push/application-push-client.js";
import {
  ReminderDispatcher,
  type DeliveryObservation,
} from "./scheduler/reminder-dispatcher.js";
import { ScheduleDispatcher } from "./schedules/schedule-dispatcher.js";
import { PgScheduleRepository } from "./schedules/schedule-repository.js";
import { buildProductionApp } from "./server.js";

export const API_VERSION = "mvp-1.40.0";

export interface RunningApi {
  close(): Promise<void>;
}

type Dispatcher = Pick<
  ReminderDispatcher,
  "recoverStaleClaims" | "dispatchDue"
>;

export function installReminderPoll(
  dispatcher: Dispatcher,
  reportFailure: (error: unknown) => void = () => undefined,
): () => void {
  const timer = setInterval(() => {
    // A quick restart leaves claims too recent for the startup recovery, so
    // every poll checks again. Recovery trouble must not block due deliveries.
    void dispatcher
      .recoverStaleClaims()
      .catch(reportFailure)
      .then(() => dispatcher.dispatchDue())
      .catch(reportFailure);
  }, 5 * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

export async function startServer(input: {
  app: {
    listen(options: { host: string; port: number }): Promise<unknown>;
    close(): Promise<unknown>;
  };
  pool: { end(): Promise<unknown> };
  dispatcher: Dispatcher;
  scheduleDispatcher?: Dispatcher;
  port: number;
  reportFailure?: (error: unknown) => void;
}): Promise<RunningApi> {
  const reportFailure = input.reportFailure ?? (() => undefined);
  let stopPolling: (() => void) | undefined;
  let stopSchedules: (() => void) | undefined;
  try {
    await input.dispatcher.recoverStaleClaims();
    await input.dispatcher.dispatchDue();
    stopPolling = installReminderPoll(input.dispatcher, reportFailure);
    if (input.scheduleDispatcher) {
      const schedules = input.scheduleDispatcher;
      // Not awaited: schedule trouble must not keep the other apps offline.
      void schedules
        .recoverStaleClaims()
        .then(() => schedules.dispatchDue())
        .catch(reportFailure);
      stopSchedules = installReminderPoll(schedules, reportFailure);
    }
    await input.app.listen({ host: "127.0.0.1", port: input.port });
    return {
      close: async () => {
        stopPolling?.();
        stopSchedules?.();
        try {
          await input.app.close();
        } finally {
          await input.pool.end();
        }
      },
    };
  } catch (error) {
    stopPolling?.();
    stopSchedules?.();
    await input.app.close().catch(reportFailure);
    await input.pool.end().catch(reportFailure);
    throw error;
  }
}

export async function start(
  input: { version: string; environment?: NodeJS.ProcessEnv } = {
    version: API_VERSION,
  },
): Promise<RunningApi> {
  const environment = input.environment ?? process.env;
  const config = loadConfig(environment);
  const { app, pool } = await buildProductionApp({
    version: input.version,
    environment,
  });
  const push = new ApplicationPushClient(
    {
      publicKey: config.vapidPublicKey,
      privateKey: config.vapidPrivateKey,
      subject: config.vapidSubject,
    },
    config.applications,
  );
  const observe = (event: DeliveryObservation) => {
    process.stdout.write(
      `${JSON.stringify({ event: "notification_delivery", ...event })}\n`,
    );
  };
  const dispatcher = new ReminderDispatcher(
    new PgReminderRepository(pool),
    push,
    () => new Date(),
    config.deadlineDeliveryLeadSeconds,
    config.applications,
    observe,
  );
  const scheduleDispatcher = new ScheduleDispatcher(
    new PgScheduleRepository(pool),
    push,
    config.applications,
    () => new Date(),
    config.deadlineDeliveryLeadSeconds,
    observe,
  );
  return startServer({
    app,
    pool,
    dispatcher,
    scheduleDispatcher,
    port: config.port,
    reportFailure: () => {
      process.stderr.write("Reminder dispatch failed.\n");
    },
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  void start().catch(() => {
    process.stderr.write("Notification API failed to start.\n");
    process.exitCode = 1;
  });
}

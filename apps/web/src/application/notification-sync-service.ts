import type { AppRepository } from "../../../../packages/domain/src";
import { flushOutbox, type FlushOutboxInput, type OutboxApi } from "../infrastructure/notifications/outbox-sync";
import { installOutboxFlush, reconcileMissingNotifications } from "../infrastructure/notifications/outbox-bootstrap";

export interface NotificationSyncService {
  flush(): Promise<void>;
  flushAfterRestore(): Promise<void>;
  start(target: Window): () => void;
}

export interface NotificationDeliveryLock {
  run<T>(operation: () => Promise<T>): Promise<T>;
}

export interface CreateNotificationSyncServiceInput {
  repository: AppRepository;
  api: OutboxApi;
  flush?: (input: FlushOutboxInput) => Promise<unknown>;
  now?: () => string;
  deliveryLock?: NotificationDeliveryLock;
}

interface StartedSync {
  timer?: ReturnType<typeof setTimeout>;
  revision: number;
  stopEvents(): void;
  stopSubscription(): void;
}

/** One queue owns manual saves, wake events and retry timers without holding a snapshot lock over HTTP. */
export function createNotificationSyncService({ repository, api, flush = flushOutbox, now, deliveryLock }: CreateNotificationSyncServiceInput): NotificationSyncService {
  const clock = now ?? (() => new Date().toISOString());
  let serial = Promise.resolve();
  let attempts = 0;
  let started: StartedSync | undefined;

  function clearTimer(binding: StartedSync): void {
    binding.revision++;
    if (binding.timer !== undefined) clearTimeout(binding.timer);
    binding.timer = undefined;
  }

  async function schedule(allowDueNow: boolean): Promise<void> {
    const binding = started;
    if (!binding || attempts > 0) return;
    clearTimer(binding);
    const revision = binding.revision;
    try {
      const snapshot = await repository.load();
      if (started !== binding || revision !== binding.revision || attempts > 0) return;
      if (!snapshot.device.pushDeviceId || !snapshot.device.pushDeviceSecret) return;
      const nextAttempt = Math.min(...snapshot.notificationOutbox.map(item => Date.parse(item.nextAttemptAt)));
      if (!Number.isFinite(nextAttempt)) return;
      const remaining = nextAttempt - Date.parse(clock());
      // An unchanged due operation must not make errors or unsupported transports spin.
      const delay = remaining > 0 ? remaining : allowDueNow ? 0 : 60_000;
      binding.timer = setTimeout(() => {
        binding.timer = undefined;
        void request().catch(() => undefined);
      }, Math.min(delay, 2_147_483_647));
    } catch {
      // A storage failure waits for an explicit save or wake event instead of polling.
    }
  }

  async function locked<T>(operation: () => Promise<T>): Promise<T> {
    if (deliveryLock) return deliveryLock.run(operation);
    const locks = globalThis.navigator?.locks;
    return locks ? locks.request("atoqueue:notification-sync", operation) : operation();
  }

  function request(): Promise<void> {
    attempts++;
    if (started) clearTimer(started);
    const attempt = serial.then(() => locked(async () => {
      await reconcileMissingNotifications({ repository, ...(now ? { now } : {}) });
      await flush({ repository, api, ...(now ? { now } : {}) });
    }));
    const result = attempt.finally(() => {
      attempts--;
      if (attempts === 0) void schedule(false);
    });
    serial = result.catch(() => undefined);
    return result;
  }

  function stop(binding: StartedSync): void {
    clearTimer(binding);
    binding.stopEvents();
    binding.stopSubscription();
    if (started === binding) started = undefined;
  }

  return {
    flush: request,
    flushAfterRestore: request,
    start(target): () => void {
      if (started) stop(started);
      const binding: StartedSync = { revision: 0, stopEvents: () => {}, stopSubscription: () => {} };
      started = binding;
      binding.stopEvents = installOutboxFlush(target, request);
      binding.stopSubscription = repository.subscribe?.(() => {
        if (started === binding && attempts === 0) void schedule(true);
      }) ?? (() => {});
      return () => stop(binding);
    },
  };
}

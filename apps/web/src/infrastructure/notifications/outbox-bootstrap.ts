import {
  backfillMissingNotifications,
  updateSnapshot,
  type AppRepository,
} from "../../../../../packages/domain/src";

/** Installs startup and browser wake hooks; the shared service also owns timed retries. */
export function installOutboxFlush(target: Pick<EventTarget, "addEventListener" | "removeEventListener"> & { document?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> }, flush: () => Promise<unknown>): () => void {
  let pending = Promise.resolve();
  let stopped = false;
  const run = () => {
    const attempt = () => stopped ? undefined : flush();
    pending = pending.then(attempt, attempt).then(() => undefined, () => undefined);
  };
  const visible = () => { if (target.document?.visibilityState === "visible") run(); };
  target.addEventListener("online", run);
  target.addEventListener("pageshow", run);
  target.document?.addEventListener("visibilitychange", visible);
  run();
  return () => {
    stopped = true;
    target.removeEventListener("online", run);
    target.removeEventListener("pageshow", run);
    target.document?.removeEventListener("visibilitychange", visible);
  };
}

/** Persists notification mappings missing from the current local state before startup delivery. */
export async function reconcileMissingNotifications(input: {
  repository: AppRepository;
  now?: () => string;
}): Promise<boolean> {
  const snapshot = await input.repository.load();
  const savedAt = input.now?.() ?? new Date().toISOString();
  const delivery = backfillMissingNotifications({
    snapshot,
    now: savedAt,
  });
  if (!delivery) return false;
  let repaired = false;
  await updateSnapshot(input.repository, latest => {
    const latestDelivery = backfillMissingNotifications({ snapshot: latest, now: savedAt });
    if (!latestDelivery) return latest;
    repaired = true;
    return { ...latest, ...latestDelivery, savedAt };
  });
  return repaired;
}

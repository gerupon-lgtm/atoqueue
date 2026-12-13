import type { AppSnapshot } from "../../../../../packages/domain/src";

// The service worker cannot read localStorage. Keep only anonymous IDs of
// retired reservations, never task IDs, text, dates, or push credentials.
const database = "atoqueue-push-targets";
const storeName = "inactive";
const retention = 48 * 60 * 60 * 1000; // twice the push provider's 24-hour TTL

export function reminderDecisions(snapshot: AppSnapshot) {
  const activeTasks = new Set(snapshot.tasks.filter(t => t.status === "active").map(t => t.id));
  const unclassified = new Set(snapshot.captures.filter(c => c.classification === "unclassified").map(c => c.id));
  const hasMemo = snapshot.settings.memoReviewFrequency !== "none"
    && snapshot.captures.some(c => c.classification === "note");
  const decisions = new Map<string, boolean>();
  for (const entry of snapshot.reminderMap) {
    const active = entry.scope === "memo" ? hasMemo
      : entry.scope === "inbox" ? unclassified.size > 0
      : entry.captureId ? unclassified.has(entry.captureId)
      : entry.taskId && activeTasks.has(entry.taskId);
    decisions.set(entry.reminderId, Boolean(active));
  }
  const latest = new Map(snapshot.notificationOutbox.map(item => [item.reminderId, item.operation]));
  for (const [id, operation] of latest) {
    if (operation === "cancel") decisions.set(id, false);
  }
  return decisions;
}

// A blocked upgrade, private mode, or storage failure must never prevent
// delivery or turn a successful task save into an error.
function withIndex<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, result: (value: T) => void) => void,
): Promise<T | undefined> {
  return new Promise(resolve => {
    let db: IDBDatabase | undefined;
    let tx: IDBTransaction | undefined;
    let value: T | undefined;
    let done = false;
    const finish = (result?: T) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      db?.close();
      resolve(result);
    };
    const timeout = setTimeout(() => {
      try { tx?.abort(); } catch { /* already finished */ }
      finish();
    }, 1200);
    try {
      const open = indexedDB.open(database, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(storeName);
      open.onerror = open.onblocked = () => finish();
      open.onsuccess = () => {
        db = open.result;
        if (done) { db.close(); return; }
        try {
          tx = db.transaction(storeName, mode);
          tx.oncomplete = () => finish(value);
          tx.onabort = () => finish();
          run(tx.objectStore(storeName), result => { value = result; });
        } catch { finish(); }
      };
    } catch { finish(); }
  });
}

export function isReminderActive(id: string): Promise<boolean | undefined> {
  return withIndex<boolean>("readonly", (store, result) => {
    const request = store.get(id);
    request.onsuccess = () => {
      const until: unknown = request.result;
      if (until === "pending" || (typeof until === "number" && until > Date.now())) result(false);
    };
  });
}

export async function updatePushTargets(snapshot: AppSnapshot | null): Promise<void> {
  const decisions = snapshot && reminderDecisions(snapshot);
  const now = Date.now();
  await withIndex("readwrite", store => {
    if (!decisions) { store.clear(); return; }
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) return;
      const active = decisions.get(String(row.key));
      if (active || (typeof row.value === "number" && row.value <= now)) row.delete();
      else if (active === undefined && row.value === "pending") row.update(now + retention);
      row.continue();
    };
    for (const [id, active] of decisions) {
      if (!active) store.put("pending", id);
    }
  });
}

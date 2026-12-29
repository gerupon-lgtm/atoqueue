import { z } from "zod";
import { validVapidPair } from "../push/vapid-validation.js";
import {
  ApplicationIdSchema,
  NotificationKeySchema,
  RouteKeySchema,
} from "@atoqueue/contracts";
const uniqueKeys = (schema: typeof NotificationKeySchema) =>
  z
    .array(schema)
    .min(1)
    .refine((keys) => new Set(keys).size === keys.length);
const ApplicationSchema = z
  .object({
    appId: ApplicationIdSchema.refine((id) => id !== "atoqueue"),
    origins: z.array(z.string()).min(1),
    vapidPublicKey: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
    vapidPrivateKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    vapidSubject: z.string().regex(/^mailto:[^\s@]+@[^\s@]+$/),
    notificationKeys: uniqueKeys(NotificationKeySchema),
    routeKeys: uniqueKeys(RouteKeySchema),
  })
  .strict();
export type NotificationApplicationConfig = z.infer<typeof ApplicationSchema>;
export class ApplicationRegistry {
  private readonly entries = new Map<string, NotificationApplicationConfig>();
  private readonly paused: ReadonlySet<string>;
  private readonly schedules: ReadonlySet<string>;
  constructor(
    input: unknown = [],
    development = false,
    pausedAppIds: readonly string[] = [],
    scheduleAppIds: readonly string[] = [],
  ) {
    const parsed = z.array(ApplicationSchema).safeParse(input);
    if (!parsed.success)
      throw new Error("Invalid notification application registry.");
    const origins = new Set<string>();
    for (const item of parsed.data) {
      if (!validVapidPair(item.vapidPublicKey, item.vapidPrivateKey))
        throw new Error("Invalid notification application VAPID keys.");
      if (this.entries.has(item.appId))
        throw new Error("Duplicate notification application.");
      for (const origin of item.origins) {
        let url: URL;
        try {
          url = new URL(origin);
        } catch {
          throw new Error("Invalid application Origin.");
        }
        if (
          url.origin !== origin ||
          url.username ||
          url.password ||
          !(
            url.protocol === "https:" ||
            (development &&
              url.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
          ) ||
          origins.has(origin) ||
          origin === "https://atoqueue.sikumilab.com"
        )
          throw new Error("Invalid or duplicate application Origin.");
        origins.add(origin);
      }
      this.entries.set(item.appId, structuredClone(item));
    }
    // A typo must not look like a successful pause.
    if (pausedAppIds.some((appId) => !this.entries.has(appId)))
      throw new Error("Invalid paused application.");
    this.paused = new Set(pausedAppIds);
    if (scheduleAppIds.some((appId) => !this.entries.has(appId)))
      throw new Error("Invalid schedule application.");
    this.schedules = new Set(scheduleAppIds);
  }
  get(appId: string): NotificationApplicationConfig | undefined {
    const value = this.entries.get(appId);
    return value && structuredClone(value);
  }
  /** Paused apps keep their data and accept cancellations, but start nothing. */
  isPaused(appId: string): boolean {
    return this.paused.has(appId);
  }
  pausedAppIds(): string[] {
    return [...this.paused];
  }
  schedulesEnabled(appId: string): boolean {
    return this.schedules.has(appId);
  }
  deliverableScheduleAppIds(): string[] {
    return [...this.schedules].filter((appId) => !this.paused.has(appId));
  }
}

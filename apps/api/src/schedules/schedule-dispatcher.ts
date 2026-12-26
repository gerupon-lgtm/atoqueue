import { NotificationPushPayloadV2Schema } from "@atoqueue/contracts";
import type { ApplicationRegistry } from "../applications/registry.js";
import type { PushClient } from "../push/push-client.js";
import {
  notificationGroupId,
  pushErrorCode,
  type DeliveryObservation,
} from "../scheduler/reminder-dispatcher.js";
import type {
  ClaimedSchedule,
  ConfirmedSchedule,
  ScheduleRepository,
} from "./schedule-repository.js";

const BATCH = 100;

/** Runs beside the reminder dispatcher; neither can hold the other up. */
export class ScheduleDispatcher {
  constructor(
    private readonly schedules: ScheduleRepository,
    private readonly push: PushClient,
    private readonly applications: ApplicationRegistry,
    private readonly clock = () => new Date(),
    private readonly deliveryLeadSeconds = 0,
    private readonly observe?: (event: DeliveryObservation) => void,
  ) {}

  async recoverStaleClaims(): Promise<void> {
    await this.schedules.recoverStaleClaims(
      new Date(this.clock().getTime() - 15 * 60_000).toISOString(),
    );
  }

  async dispatchDue(): Promise<void> {
    const appIds = this.applications.deliverableScheduleAppIds();
    if (appIds.length === 0) return;
    const time = this.clock();
    const now = time.toISOString();
    const dueBefore = new Date(
      time.getTime() + this.deliveryLeadSeconds * 1_000,
    ).toISOString();
    let claims: ClaimedSchedule[];
    do {
      claims = await this.schedules.claimDue({
        now,
        dueBefore,
        appIds,
        limit: BATCH,
      });
      const results = await Promise.allSettled(
        claims.map((claim) => this.deliver(claim, now, dueBefore)),
      );
      // One unsaved result must not stop the others; its claim is recovered.
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    } while (claims.length === BATCH);
  }

  private async deliver(
    claim: ClaimedSchedule,
    now: string,
    dueBefore: string,
  ): Promise<void> {
    const item = await this.schedules.confirmClaim(claim, dueBefore);
    if (!item) return;
    const code = await this.send(item);
    if (code === null) {
      await this.schedules.markSent(item, now);
      return this.record(item, "sent", null, item.attemptCount);
    }
    if (
      (code === "push_404" || code === "push_410") &&
      (await this.schedules.disableDevice(item, now, code))
    )
      return this.record(item, "expired", code, item.attemptCount);
    await this.schedules.markFailed(item, now, code);
    this.record(
      item,
      item.attemptCount >= 3 ? "failed" : "retry",
      code,
      item.attemptCount + 1,
    );
  }

  /** The error code, or null when the push service accepted the notice. */
  private async send(item: ConfirmedSchedule): Promise<string | null> {
    const { appId, notificationKey, routeKey, fireAt, subscription } = item;
    try {
      const application = this.applications.get(appId);
      if (
        !application?.notificationKeys.includes(notificationKey) ||
        !application.routeKeys.includes(routeKey)
      )
        return "push_error";
      const { statusCode } = await this.push.send({
        appId,
        subscription,
        payload: NotificationPushPayloadV2Schema.parse({
          version: 2,
          appId,
          type: "reminder_due",
          reminderId: item.id,
          notificationKey,
          routeKey,
          groupId: notificationGroupId(`${appId}\0${notificationKey}`, fireAt),
        }),
      });
      return statusCode >= 200 && statusCode < 300
        ? null
        : pushErrorCode(statusCode);
    } catch {
      return "push_error";
    }
  }

  private record(
    { appId }: ConfirmedSchedule,
    outcome: DeliveryObservation["outcome"],
    errorCode: string | null,
    attemptCount: number,
  ): void {
    try {
      this.observe?.({
        appId,
        protocolVersion: 2,
        outcome,
        errorCode,
        attemptCount,
        count: 1,
      });
    } catch {
      // Observability failures must not replay a successful delivery.
    }
  }
}

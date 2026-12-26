import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  PutScheduleRequestSchema,
  ScheduleResponseSchema,
} from "@atoqueue/contracts";
import type { ApplicationRegistry } from "../applications/registry.js";
import { authenticateDevice } from "../devices/authenticate-device.js";
import type { DeviceRepository } from "../devices/device-repository.js";
import { ApiError } from "../errors/api-error.js";
import type { DeviceRateLimiter } from "../plugins/security.js";
import { HOLIDAYS_THROUGH } from "./calendar.js";
import type { MemberRecord, PgMemberRepository } from "./member-repository.js";
import { authenticateMember, managerRequired } from "./member-routes.js";
import { bearer, openApplication, parse } from "./route-support.js";
import type { PgScheduleRepository } from "./schedule-repository.js";
import type { ScheduleRecord } from "./schedule-state.js";

const path = "/v2/apps/:appId/schedules/:scheduleId";
const uuid = z.string().uuid();
const respond = (record: ScheduleRecord, withDefinition = false) =>
  ScheduleResponseSchema.parse({
    appId: record.appId,
    scheduleId: record.id,
    revision: record.revision,
    status: record.definition.status,
    nextAt: record.nextAt,
    holidaysThrough: HOLIDAYS_THROUGH,
    updatedAt: record.updatedAt,
    ...(withDefinition ? { definition: record.definition } : {}),
  });

export function registerScheduleRoutes(
  app: FastifyInstance,
  registry: ApplicationRegistry,
  devices: DeviceRepository,
  members: PgMemberRepository,
  schedules: PgScheduleRepository,
  now: () => string,
  limiter: DeviceRateLimiter,
): void {
  const open = (request: FastifyRequest) => ({
    appId: openApplication(registry, request.params),
    scheduleId: parse(
      uuid,
      (request.params as { scheduleId?: string }).scheduleId,
    ),
  });
  const admit = async (
    request: FastifyRequest,
    appId: string,
    by: { memberId: string } | { deviceId: string },
  ): Promise<MemberRecord> => {
    if ("memberId" in by) {
      const member = await authenticateMember(
        members,
        appId,
        by.memberId,
        bearer(request),
      );
      limiter.consumeDevice(`${appId}:member:${by.memberId}`);
      return member;
    }
    const { deviceId } = by;
    await authenticateDevice(
      devices,
      { appId, protocolVersion: 2 },
      deviceId,
      bearer(request),
    );
    limiter.consumeDevice(`${appId}:${deviceId}`);
    // A page from before linking: its device becomes a group of its own.
    return members.createOrAdopt({
      id: deviceId,
      spaceId: deviceId,
      appId,
      secretHash: (await devices.findByDeviceId(deviceId))!.secretHash,
      deviceId,
      rotateSecret: false,
      now: now(),
    });
  };
  const missing = () =>
    new ApiError(404, "SCHEDULE_NOT_FOUND", "Schedule not found.");

  app.put(path, async (request, reply) => {
    const { appId, scheduleId } = open(request);
    parse(z.object({}).strict(), request.query);
    const body = parse(PutScheduleRequestSchema, request.body);
    const { revision, base, by, definition } =
      "memberId" in body
        ? (({ memberId, revision, base, ...definition }) => ({
            by: { memberId },
            revision,
            base,
            definition,
          }))(body)
        : (({ deviceId, revision, ...definition }) => ({
            by: { deviceId },
            revision,
            base: undefined,
            definition,
          }))(body);
    const application = registry.get(appId)!;
    if (
      !application.notificationKeys.includes(definition.notificationKey) ||
      !application.routeKeys.includes(definition.routeKey)
    )
      throw new ApiError(400, "INVALID_REQUEST", "Request validation failed.");
    const member = await admit(request, appId, by);
    const result = await schedules.put(
      {
        id: scheduleId,
        appId,
        spaceId: member.spaceId,
        memberId: member.id,
        revision,
        base,
        definition,
        now: now(),
      },
      !registry.isPaused(appId),
    );
    if ("record" in result)
      return reply
        .code(result.kind === "created" ? 201 : 200)
        .send(respond(result.record));
    if (result.kind === "not_manager") throw managerRequired();
    if (result.kind === "stale")
      throw new ApiError(409, "STALE_REVISION", "A newer revision is stored.");
    if (result.kind === "creation_refused")
      throw new ApiError(
        503,
        "PUSH_UNAVAILABLE",
        "Application paused.",
        undefined,
        300,
      );
    if (result.kind === "too_many")
      throw new ApiError(400, "INVALID_SCHEDULE", "Too many schedules.");
    throw missing();
  });

  app.get(path, async (request) => {
    const { appId, scheduleId } = open(request);
    const by = parse(
      z.union([
        z.object({ memberId: uuid }).strict(),
        z.object({ deviceId: uuid }).strict(),
      ]),
      request.query,
    );
    const member = await admit(request, appId, by);
    if (member.role !== "manager") throw managerRequired();
    const record = await schedules.find(member.spaceId, scheduleId);
    if (!record) throw missing();
    return respond(record, "memberId" in by);
  });
}

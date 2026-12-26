import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ApplicationIdSchema,
  PutScheduleRequestSchema,
  ScheduleResponseSchema,
} from "@atoqueue/contracts";
import type { ApplicationRegistry } from "../applications/registry.js";
import { authenticateDevice } from "../devices/authenticate-device.js";
import type { DeviceRepository } from "../devices/device-repository.js";
import { ApiError } from "../errors/api-error.js";
import type { DeviceRateLimiter } from "../plugins/security.js";
import { HOLIDAYS_THROUGH } from "./calendar.js";
import type { ScheduleRepository } from "./schedule-repository.js";
import type { ScheduleRecord } from "./schedule-state.js";

const path = "/v2/apps/:appId/schedules/:scheduleId";
const paramsSchema = z
  .object({ appId: ApplicationIdSchema, scheduleId: z.string().uuid() })
  .strict();
const invalid = () =>
  new ApiError(400, "INVALID_REQUEST", "Request validation failed.");
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw invalid();
  return result.data;
}
const respond = (record: ScheduleRecord) =>
  ScheduleResponseSchema.parse({
    appId: record.appId,
    scheduleId: record.id,
    revision: record.revision,
    status: record.definition.status,
    nextAt: record.nextAt,
    holidaysThrough: HOLIDAYS_THROUGH,
    updatedAt: record.updatedAt,
  });

export function registerScheduleRoutes(
  app: FastifyInstance,
  registry: ApplicationRegistry,
  devices: DeviceRepository,
  schedules: ScheduleRepository,
  now: () => string,
  limiter: DeviceRateLimiter,
): void {
  const open = (request: FastifyRequest) => {
    const params = parse(paramsSchema, request.params);
    if (!registry.schedulesEnabled(params.appId))
      throw new ApiError(404, "APP_NOT_FOUND", "Application not found.");
    return params;
  };
  const admit = async (
    request: FastifyRequest,
    appId: string,
    deviceId: string,
  ) => {
    const [scheme, secret] = (request.headers.authorization ?? "").split(" ");
    await authenticateDevice(
      devices,
      { appId, protocolVersion: 2 },
      deviceId,
      scheme === "Bearer" ? secret : undefined,
    );
    limiter.consumeDevice(`${appId}:${deviceId}`);
  };
  const missing = () =>
    new ApiError(404, "SCHEDULE_NOT_FOUND", "Schedule not found.");

  app.put(path, async (request, reply) => {
    const { appId, scheduleId } = open(request);
    parse(z.object({}).strict(), request.query);
    const { deviceId, revision, ...definition } = parse(
      PutScheduleRequestSchema,
      request.body,
    );
    const application = registry.get(appId)!;
    if (
      !application.notificationKeys.includes(definition.notificationKey) ||
      !application.routeKeys.includes(definition.routeKey)
    )
      throw invalid();
    await admit(request, appId, deviceId);
    const result = await schedules.put(
      { id: scheduleId, appId, deviceId, revision, definition, now: now() },
      !registry.isPaused(appId),
    );
    if ("record" in result)
      return reply
        .code(result.kind === "created" ? 201 : 200)
        .send(respond(result.record));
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
    const { deviceId } = parse(
      z.object({ deviceId: z.string().uuid() }).strict(),
      request.query,
    );
    await admit(request, appId, deviceId);
    const record = await schedules.find(deviceId, scheduleId);
    if (!record) throw missing();
    return respond(record);
  });
}

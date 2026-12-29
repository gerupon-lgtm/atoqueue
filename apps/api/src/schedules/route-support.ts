import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { ApplicationIdSchema } from "@atoqueue/contracts";
import type { ApplicationRegistry } from "../applications/registry.js";
import { ApiError } from "../errors/api-error.js";

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new ApiError(400, "INVALID_REQUEST", "Request validation failed.");
  return result.data;
}
/** Schedules and linking exist only for the listed applications. */
export function openApplication(
  registry: ApplicationRegistry,
  params: unknown,
): string {
  const { appId } = parse(z.object({ appId: ApplicationIdSchema }), params);
  if (!registry.schedulesEnabled(appId))
    throw new ApiError(404, "APP_NOT_FOUND", "Application not found.");
  return appId;
}
export const bearer = (request: FastifyRequest): string | undefined => {
  const [scheme, secret] = (request.headers.authorization ?? "").split(" ");
  return scheme === "Bearer" ? secret : undefined;
};

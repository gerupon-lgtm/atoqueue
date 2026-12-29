import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import argon2 from "argon2";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  AcceptLinkRequestSchema,
  CreateMemberRequestSchema,
  LinkCodeResponseSchema,
  ManagementRequestResponseSchema,
  MemberCredentialSchema,
  MemberListSchema,
  PreviewRecoveryRequestSchema,
  PutRecoveryCodeRequestSchema,
  RecoverRequestSchema,
  RecoveryPreviewSchema,
  SetReceivingRequestSchema,
  SetRoleRequestSchema,
  type MemberDevice,
} from "@atoqueue/contracts";
import type { ApplicationRegistry } from "../applications/registry.js";
import { authenticateDevice } from "../devices/authenticate-device.js";
import type { DeviceRepository } from "../devices/device-repository.js";
import { ApiError, type ErrorCode } from "../errors/api-error.js";
import type { LinkRateLimiter } from "../plugins/security.js";
import type { MemberRecord, PgMemberRepository } from "./member-repository.js";
import { bearer, openApplication, parse } from "./route-support.js";

const CODE_MINUTES = 10;
const base = "/v2/apps/:appId/members";
const uuid = z.string().uuid();
const empty = z.object({}).strict();
const digits = (length: number) =>
  String(randomInt(10 ** length)).padStart(length, "0");
const hashCode = (appId: string, code: string) =>
  createHash("sha256").update(`${appId}\0${code}`).digest("hex");

export async function authenticateMember(
  members: PgMemberRepository,
  appId: string,
  memberId: string,
  secret: string | undefined,
): Promise<MemberRecord> {
  const member = await members.find(appId, memberId);
  if (!member || !secret || !(await argon2.verify(member.secretHash, secret)))
    throw new ApiError(
      401,
      "MEMBER_UNAUTHORIZED",
      "Member authentication failed.",
    );
  return member;
}
const recoveryRefused = () =>
  new ApiError(
    404,
    "RECOVERY_CODE_INVALID",
    "The recovery code is wrong or no longer valid.",
  );
export const managerRequired = () =>
  new ApiError(403, "MANAGER_REQUIRED", "Management approval is required.");

const failures: Record<
  "not_manager" | "missing" | "mismatch" | "last_manager",
  [number, ErrorCode, string]
> = {
  not_manager: [403, "MANAGER_REQUIRED", "Management approval is required."],
  missing: [404, "MEMBER_NOT_FOUND", "Member not found."],
  mismatch: [409, "CHECK_NUMBER_MISMATCH", "The number does not match."],
  last_manager: [409, "LAST_MANAGER", "Another manager is required first."],
};
function settle(result: "done" | keyof typeof failures): void {
  if (result !== "done") throw new ApiError(...failures[result]);
}

export function registerMemberRoutes(
  app: FastifyInstance,
  registry: ApplicationRegistry,
  devices: DeviceRepository,
  members: PgMemberRepository,
  now: () => string,
  limiter: LinkRateLimiter,
): void {
  const open = (request: FastifyRequest) =>
    openApplication(registry, request.params);
  const target = (request: FastifyRequest) =>
    parse(uuid, (request.params as { memberId?: string }).memberId);
  const admit = async (request: FastifyRequest, appId: string, id: string) => {
    const member = await authenticateMember(
      members,
      appId,
      id,
      bearer(request),
    );
    limiter.consumeDevice(`${appId}:member:${id}`);
    return member;
  };
  const proveDevice = async (
    appId: string,
    device: MemberDevice | null | undefined,
  ) => {
    if (!device) return null;
    await authenticateDevice(
      devices,
      { appId, protocolVersion: 2 },
      device.deviceId,
      device.deviceSecret,
    );
    return device.deviceId;
  };
  const credential = async () => {
    const memberSecret = randomBytes(32).toString("base64url");
    return {
      memberSecret,
      secretHash: await argon2.hash(memberSecret, { type: argon2.argon2id }),
    };
  };
  const answer = (member: MemberRecord, memberSecret: string) =>
    MemberCredentialSchema.parse({
      memberId: member.id,
      memberSecret,
      role: member.role,
      groupId: member.spaceId,
    });

  app.post(base, async (request, reply) => {
    const appId = open(request);
    const { device } = parse(CreateMemberRequestSchema, request.body);
    limiter.consumeLink(appId, "create", request.ip);
    const deviceId = await proveDevice(appId, device);
    const { memberSecret, secretHash } = await credential();
    const member = await members.createOrAdopt({
      id: randomUUID(),
      spaceId: randomUUID(),
      appId,
      secretHash,
      deviceId,
      rotateSecret: true,
      now: now(),
    });
    return reply.code(201).send(answer(member, memberSecret));
  });

  app.post(`${base}/accept`, async (request, reply) => {
    const appId = open(request);
    const { code, device } = parse(AcceptLinkRequestSchema, request.body);
    limiter.consumeLink(appId, "accept", request.ip);
    const deviceId = await proveDevice(appId, device);
    const { memberSecret, secretHash } = await credential();
    const member = await members.accept({
      id: randomUUID(),
      appId,
      secretHash,
      deviceId,
      codeHash: hashCode(appId, code),
      now: now(),
    });
    if (!member)
      throw new ApiError(
        404,
        "LINK_CODE_INVALID",
        "The code is wrong, used or expired.",
      );
    return reply.code(201).send(answer(member, memberSecret));
  });

  app.post(`${base}/recover/preview`, async (request) => {
    const appId = open(request);
    const { code } = parse(PreviewRecoveryRequestSchema, request.body);
    limiter.consumeLink(appId, "recover", request.ip);
    const preview = await members.previewRecovery(appId, hashCode(appId, code));
    if (!preview) throw recoveryRefused();
    return RecoveryPreviewSchema.parse(preview);
  });

  app.post(`${base}/recover`, async (request, reply) => {
    const appId = open(request);
    const input = parse(RecoverRequestSchema, request.body);
    const { code, memberId: id, memberSecret, newCode, device } = input;
    limiter.consumeLink(appId, "recover", request.ip);
    const newHash = hashCode(appId, newCode);
    const recovered = await members.recover({
      id,
      spaceId: randomUUID(),
      appId,
      secretHash: await argon2.hash(memberSecret, { type: argon2.argon2id }),
      deviceId: await proveDevice(appId, device),
      codeHash: hashCode(appId, code),
      newHash,
      now: now(),
    });
    const member =
      recovered ?? (await members.findRecovered(appId, id, newHash));
    if (!member || !(await argon2.verify(member.secretHash, memberSecret)))
      throw recoveryRefused();
    return reply.code(201).send({
      role: member.role,
      groupId: member.spaceId,
      recoveryCodeAt: await members.recoveryCodeAt(member.spaceId),
    });
  });

  app.put(`${base}/:memberId/recovery-code`, async (request) => {
    const appId = open(request);
    const { code } = parse(PutRecoveryCodeRequestSchema, request.body);
    const me = await admit(request, appId, target(request));
    const saved = await members.setRecoveryCode({
      memberId: me.id,
      codeHash: hashCode(appId, code),
      now: now(),
    });
    if (!saved) throw managerRequired();
    return { recoveryCodeAt: await members.recoveryCodeAt(me.spaceId) };
  });

  app.get(`${base}/:memberId`, async (request) => {
    const appId = open(request);
    const me = await admit(request, appId, target(request));
    return MemberListSchema.parse({
      groupId: me.spaceId,
      recoveryCodeAt:
        me.role === "manager" ? await members.recoveryCodeAt(me.spaceId) : null,
      members: (await members.list(me)).map((item) => ({
        memberId: item.id,
        role: item.role,
        receiving: item.receiving,
        requested: item.requested,
        createdAt: item.createdAt,
      })),
    });
  });

  app.post(`${base}/:memberId/codes`, async (request, reply) => {
    const appId = open(request);
    parse(empty, request.body ?? {});
    const me = await admit(request, appId, target(request));
    const code = digits(8);
    const expiresAt = new Date(
      Date.parse(now()) + CODE_MINUTES * 60_000,
    ).toISOString();
    const issued = await members.issueCode({
      memberId: me.id,
      appId,
      codeHash: hashCode(appId, code),
      expiresAt,
    });
    if (!issued) throw managerRequired();
    return reply
      .code(201)
      .send(LinkCodeResponseSchema.parse({ code, expiresAt }));
  });

  app.put(`${base}/:memberId/receiving`, async (request) => {
    const appId = open(request);
    const { device } = parse(SetReceivingRequestSchema, request.body);
    const me = await admit(request, appId, target(request));
    const deviceId = await proveDevice(appId, device);
    await members.setDevice(me.id, deviceId, now());
    return { receiving: deviceId !== null };
  });

  app.post(`${base}/:memberId/management-request`, async (request, reply) => {
    const appId = open(request);
    parse(empty, request.body ?? {});
    const me = await admit(request, appId, target(request));
    const checkNumber = digits(4);
    await members.requestManagement(me.id, checkNumber, now());
    return reply
      .code(201)
      .send(ManagementRequestResponseSchema.parse({ checkNumber }));
  });

  app.put(`${base}/:memberId/role`, async (request) => {
    const appId = open(request);
    const { by, role, checkNumber } = parse(SetRoleRequestSchema, request.body);
    await admit(request, appId, by);
    settle(
      await members.setRole({
        by,
        target: target(request),
        role,
        checkNumber,
        now: now(),
      }),
    );
    return { role };
  });

  app.delete(`${base}/:memberId`, async (request, reply) => {
    const appId = open(request);
    const { by } = parse(z.object({ by: uuid }).strict(), request.query);
    await admit(request, appId, by);
    settle(await members.remove(by, target(request)));
    return reply.code(204).send();
  });
}

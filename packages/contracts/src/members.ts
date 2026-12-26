import { z } from "zod";

const secret = z.string().min(1).max(256);
const memberId = z.string().uuid();
const role = z.enum(["manager", "receiver"]);
const checkNumber = z.string().regex(/^\d{4}$/);
const code = z.string().regex(/^\d{8}$/);
const deviceSchema = z
  .object({ deviceId: z.string().uuid(), deviceSecret: secret })
  .strict();

/** Linked devices have numbers only: no name or account field exists. */
export const CreateMemberRequestSchema = z
  .object({ device: deviceSchema.optional() })
  .strict();
export const AcceptLinkRequestSchema = z
  .object({ code, device: deviceSchema.optional() })
  .strict();
export const SetReceivingRequestSchema = z
  .object({ device: deviceSchema.nullable() })
  .strict();
export const SetRoleRequestSchema = z
  .object({ by: memberId, role, checkNumber: checkNumber.optional() })
  .strict();
export const MemberCredentialSchema = z
  .object({ memberId, memberSecret: secret, role })
  .strict();
export const LinkCodeResponseSchema = z
  .object({ code, expiresAt: z.iso.datetime() })
  .strict();
export const ManagementRequestResponseSchema = z
  .object({ checkNumber })
  .strict();
export const MemberListSchema = z
  .object({
    members: z.array(
      z
        .object({
          memberId,
          role,
          receiving: z.boolean(),
          requested: z.boolean(),
          createdAt: z.iso.datetime(),
        })
        .strict(),
    ),
  })
  .strict();

export type MemberDevice = z.infer<typeof deviceSchema>;
export type MemberCredential = z.infer<typeof MemberCredentialSchema>;
export type MemberList = z.infer<typeof MemberListSchema>;

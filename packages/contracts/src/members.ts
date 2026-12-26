import { z } from "zod";

const secret = z.string().min(1).max(256);
const memberId = z.string().uuid();
const role = z.enum(["manager", "receiver"]);
const checkNumber = z.string().regex(/^\d{4}$/);
const code = z.string().regex(/^\d{8}$/);
/** 100 random bits without I, L, O and U, made and shown on the device. */
const recoveryCode = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{20}$/);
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
export const PutRecoveryCodeRequestSchema = z
  .object({ code: recoveryCode })
  .strict();
export const PreviewRecoveryRequestSchema = PutRecoveryCodeRequestSchema;
export const RecoveryPreviewSchema = z
  .object({
    members: z.number().int(),
    receiving: z.number().int(),
    schedules: z.number().int(),
  })
  .strict();
/**
 * The new secrets are made on the device: a request repeated after a lost
 * reply proves by them that it is the same recovery.
 */
export const RecoverRequestSchema = z
  .object({
    code: recoveryCode,
    memberId,
    memberSecret: z.string().regex(/^[\w-]{43}$/),
    newCode: recoveryCode,
    device: deviceSchema.optional(),
  })
  .strict()
  .refine((value) => value.code !== value.newCode);
export const MemberCredentialSchema = z
  .object({ memberId, memberSecret: secret, role, groupId: z.string().uuid() })
  .strict();
export const LinkCodeResponseSchema = z
  .object({ code, expiresAt: z.iso.datetime() })
  .strict();
export const ManagementRequestResponseSchema = z
  .object({ checkNumber })
  .strict();
export const MemberListSchema = z
  .object({
    /** When the current recovery code was stored; null for receivers. */
    recoveryCodeAt: z.iso.datetime().nullable(),
    /** Same for all linked devices, new after a recovery. Not a secret. */
    groupId: z.string().uuid(),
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

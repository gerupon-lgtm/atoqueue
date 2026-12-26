import { z } from "zod";
import {
  ApplicationIdSchema,
  NotificationKeySchema,
  RouteKeySchema,
} from "./v2.js";

// A bounded calendar keeps every calculation finite.
const inRange = (value: string) => value >= "2000" && value < "2200";
const date = z.iso.date().refine(inRange);
const month = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .refine(inRange);
const days = z.number().int().min(1).max(366);
const unique = (values: readonly unknown[]) =>
  new Set(values).size === values.length;

/** `to` is the first day the notification no longer applies. */
const PeriodSchema = z.object({ from: date, to: date.nullable() }).strict();
const OnceRuleSchema = z.object({ type: z.literal("once"), date }).strict();
const MonthlyRuleSchema = z
  .object({
    type: z.literal("monthly"),
    start: month,
    until: month.nullable(),
    everyMonths: z.number().int().min(1).max(120),
    day: z.union([z.number().int().min(1).max(31), z.literal("last")]),
    shift: z.enum(["none", "before", "after"]),
  })
  .strict();

/**
 * The whole anonymous schedule is replaced on every change, ordered by
 * `revision`. Names, amounts, counterparties and free text have no field.
 */
export const ScheduleDefinitionSchema = z
  .object({
    status: z.enum(["active", "stopped"]),
    notificationKey: NotificationKeySchema,
    routeKey: RouteKeySchema,
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    rule: z.discriminatedUnion("type", [OnceRuleSchema, MonthlyRuleSchema]),
    leadDays: z.array(days).max(5).refine(unique),
    repeatDays: days.nullable(),
    periods: z
      .array(PeriodSchema)
      .min(1)
      .max(50)
      .refine((items) =>
        items.every((item, index) => {
          const next = items[index + 1];
          return (
            (item.to === null ? !next : item.from <= item.to) &&
            (!next || item.to! <= next.from)
          );
        }),
      ),
    resolved: z
      .array(z.union([z.literal("once"), month]))
      .max(400)
      .refine(unique),
    holdUntil: z.iso.datetime().refine(inRange).nullable(),
  })
  .strict();

const revision = z.number().int().min(1).max(2_147_483_647);
/** `deviceId` alone is the form used before devices could be linked. */
export const PutScheduleRequestSchema = z.union([
  ScheduleDefinitionSchema.extend({
    memberId: z.string().uuid(),
    revision,
    base: revision.optional(),
  }).strict(),
  ScheduleDefinitionSchema.extend({
    deviceId: z.string().uuid(),
    revision,
  }).strict(),
]);

export const ScheduleResponseSchema = z
  .object({
    appId: ApplicationIdSchema,
    scheduleId: z.string().uuid(),
    revision: z.number().int().positive(),
    status: z.enum(["active", "stopped"]),
    nextAt: z.iso.datetime().nullable(),
    holidaysThrough: date,
    updatedAt: z.iso.datetime(),
    /** Only when read by a linked manager, to merge concurrent changes. */
    definition: ScheduleDefinitionSchema.optional(),
  })
  .strict();

export type ScheduleDefinition = z.infer<typeof ScheduleDefinitionSchema>;
export type PutScheduleRequest = z.infer<typeof PutScheduleRequestSchema>;
export type ScheduleResponse = z.infer<typeof ScheduleResponseSchema>;

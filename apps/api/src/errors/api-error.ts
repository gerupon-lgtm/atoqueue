export type ErrorCode =
  | "APP_NOT_FOUND"
  | "APP_ORIGIN_FORBIDDEN"
  | "INVALID_REQUEST"
  | "INVALID_SCHEDULE"
  | "DEVICE_UNAUTHORIZED"
  | "DEVICE_NOT_FOUND"
  | "REMINDER_NOT_FOUND"
  | "IDEMPOTENCY_CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "RATE_LIMITED"
  | "INTERNAL_ERROR"
  | "PUSH_UNAVAILABLE"
  | "SCHEDULE_NOT_FOUND"
  | "STALE_REVISION"
  | "MEMBER_UNAUTHORIZED"
  | "MEMBER_NOT_FOUND"
  | "MANAGER_REQUIRED"
  | "LINK_CODE_INVALID"
  | "CHECK_NUMBER_MISMATCH"
  | "LAST_MANAGER"
  | "RECOVERY_CODE_INVALID";

export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: Array<{ path: string; reason: string }>,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

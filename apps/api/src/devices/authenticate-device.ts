import argon2 from "argon2";
import { ApiError } from "../errors/api-error.js";
import type { DeviceRepository } from "./device-repository.js";

export async function authenticateDevice(
  devices: DeviceRepository,
  expected: { appId: string; protocolVersion: 1 | 2 },
  deviceId: string,
  bearer: string | undefined,
): Promise<void> {
  const device = await devices.findByDeviceId(deviceId);
  if (
    !device ||
    (device.appId ?? "atoqueue") !== expected.appId ||
    (device.protocolVersion ?? 1) !== expected.protocolVersion
  )
    throw new ApiError(404, "DEVICE_NOT_FOUND", "Device not found.");
  if (
    !bearer ||
    !(await argon2.verify(device.secretHash, bearer)) ||
    device.status !== "active"
  )
    throw new ApiError(
      401,
      "DEVICE_UNAUTHORIZED",
      "Device authentication failed.",
    );
}

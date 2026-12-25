import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod";
import { MachineDeviceKeySchema } from "../schemas/machines";

const LinkedDeviceSchema = z.object({
	organizationId: z.string().min(1).max(200),
	deviceId: z.uuid(),
	key: MachineDeviceKeySchema,
	name: z.string().trim().min(1).max(100),
	linkedAt: z.string().max(40),
});
export type LinkedMachineDevice = z.infer<typeof LinkedDeviceSchema>;

const DeviceStatusSchema = z.object({
	deviceId: z.uuid(),
	organizationId: z.string().min(1).max(200),
	descopeTenantId: z.string().min(1).max(200).nullable(),
	lastSeenAt: z.iso.datetime().nullable(),
});
type LocalMachineDeviceStatus = z.infer<typeof DeviceStatusSchema>;

export const machineDevicesFile = (configDir: string) =>
	join(configDir, "machine-devices.json");
export const machineDeviceStatusFile = (configDir: string) =>
	join(configDir, "machine-device-status.json");

export function readLinkedMachineDevices(path: string): LinkedMachineDevice[] {
	try {
		const { devices } = JSON.parse(readFileSync(path, "utf8"));
		return Array.isArray(devices)
			? devices.flatMap((entry) => {
					const parsed = LinkedDeviceSchema.safeParse(entry);
					return parsed.success ? [parsed.data] : [];
				})
			: [];
	} catch {
		return [];
	}
}

export function readMachineDeviceStatuses(
	configDir: string,
): LocalMachineDeviceStatus[] {
	try {
		return z
			.array(DeviceStatusSchema)
			.parse(
				JSON.parse(readFileSync(machineDeviceStatusFile(configDir), "utf8")),
			);
	} catch {
		return [];
	}
}

export function findLocalMachineDevice(
	configDir: string,
	organization: string | undefined,
) {
	if (!organization) return;
	const devices = readLinkedMachineDevices(machineDevicesFile(configDir));
	const statuses = readMachineDeviceStatuses(configDir);
	// Use an alias only when the signed-in device list verified both the
	// organization mapping and this exact device. Never match by machine name.
	const matches = (status: LocalMachineDeviceStatus, selector: string) =>
		status.organizationId === selector || status.descopeTenantId === selector;
	for (const status of statuses) {
		if (!matches(status, organization)) continue;
		const device = devices.find(
			(entry) =>
				entry.deviceId === status.deviceId &&
				matches(status, entry.organizationId),
		);
		if (device) return { device, status };
	}
	const device = devices.find((entry) => entry.organizationId === organization);
	return device ? { device, status: undefined } : undefined;
}

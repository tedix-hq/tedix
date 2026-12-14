import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MachineDeviceKeySchema } from "@tedix/api-contract/schemas/machines";
import * as z from "zod";

/**
 * This Mac's links to organizations. The Tedix Desktop app writes an entry
 * when the signed-in person links the Mac; the runner that serves machine
 * tools then claims under the entry's name with its device key.
 */
const LinkedDeviceSchema = z.object({
	organizationId: z.string().min(1).max(200),
	deviceId: z.uuid(),
	key: MachineDeviceKeySchema,
	name: z.string().trim().min(1).max(100),
	linkedAt: z.string().max(40),
});
export type LinkedMachineDevice = z.infer<typeof LinkedDeviceSchema>;

export function machineDevicesPath(env: NodeJS.ProcessEnv): string {
	return join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"machine-devices.json",
	);
}

export function readLinkedMachineDevices(
	env: NodeJS.ProcessEnv,
): LinkedMachineDevice[] {
	try {
		const file = JSON.parse(readFileSync(machineDevicesPath(env), "utf8")) as {
			devices?: unknown;
		};
		return Array.isArray(file?.devices)
			? file.devices.flatMap((entry) => {
					const parsed = LinkedDeviceSchema.safeParse(entry);
					return parsed.success ? [parsed.data] : [];
				})
			: [];
	} catch {
		return [];
	}
}

export function linkedMachineDevice(
	env: NodeJS.ProcessEnv,
	organizationId: string | undefined,
): LinkedMachineDevice | undefined {
	if (!organizationId) return undefined;
	return readLinkedMachineDevices(env).find(
		(device) => device.organizationId === organizationId,
	);
}

/** Forget a revoked link, so this Mac shows as not linked until linked again. */
export function forgetLinkedMachineDevice(
	env: NodeJS.ProcessEnv,
	deviceId: string,
): void {
	const devices = readLinkedMachineDevices(env);
	const kept = devices.filter((device) => device.deviceId !== deviceId);
	if (kept.length === devices.length) return;
	const path = machineDevicesPath(env);
	writeFileSync(
		`${path}.tmp`,
		`${JSON.stringify({ devices: kept }, null, "\t")}\n`,
		{
			mode: 0o600,
		},
	);
	chmodSync(`${path}.tmp`, 0o600);
	renameSync(`${path}.tmp`, path);
}

import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	findLocalMachineDevice,
	machineDevicesFile,
	readLinkedMachineDevices,
} from "@tedix/api-contract/utils/local-machine-devices";

function configDir(env: NodeJS.ProcessEnv): string {
	return env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
}

export function machineDevicesPath(env: NodeJS.ProcessEnv): string {
	return machineDevicesFile(configDir(env));
}

export function linkedMachineDevice(
	env: NodeJS.ProcessEnv,
	organizationId: string | undefined,
) {
	return findLocalMachineDevice(configDir(env), organizationId)?.device;
}

/** Forget a revoked link, so this Mac shows as not linked until linked again. */
export function forgetLinkedMachineDevice(
	env: NodeJS.ProcessEnv,
	deviceId: string,
): void {
	const path = machineDevicesPath(env);
	const devices = readLinkedMachineDevices(path);
	const kept = devices.filter((device) => device.deviceId !== deviceId);
	if (kept.length === devices.length) return;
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

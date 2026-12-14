/**
 * Macs linked to an organization from the signed-in Desktop app. A linked
 * Mac's runner claims tool calls only with the device key it got at linking.
 * Once revoked, its claims are refused, no call is queued for it and its open
 * connection is closed.
 */

import {
	MACHINE_DEVICE_KEY_PREFIX,
	MACHINE_DEVICE_REVOKED_MESSAGE,
	type MachineDevice,
} from "@tedix/api-contract/schemas/machines";
import {
	findMachineDeviceForName,
	getMachineDevice,
	touchMachineDevice,
} from "@tedix/db/queries/machine-devices";
import type { MachineDeviceRow } from "@tedix/db/schema/machines";
import { sha256Hex, timingSafeEqual } from "@tedix/worker-kit/crypto";
import type { BaseContext } from "../rpc/orpc";
import { machineConnectionStub } from "./machine-connections";

type Deps = Pick<BaseContext, "db" | "env">;

export function newMachineDeviceKey(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	const base64 = btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	return `${MACHINE_DEVICE_KEY_PREFIX}${base64}`;
}

export const machineDeviceKeyHash = (key: string) => sha256Hex(key);

export function toMachineDevice(
	row: MachineDeviceRow,
	canRevoke: boolean,
): MachineDevice {
	return {
		deviceId: row.id,
		name: row.name,
		linkedBy: { userId: row.linkedByUserId, name: row.linkedByName },
		linkedAt: row.linkedAt,
		lastSeenAt: row.lastSeenAt,
		canRevoke,
	};
}

/**
 * Why a claim for this machine is refused, or null when it may go on. With a
 * device, only that device's key, under its own name, from the account that
 * linked it, counts. Without one, a name a Mac was linked under is refused,
 * so a runner without the key cannot answer for a linked or revoked Mac.
 */
export async function machineClaimRefusal(
	deps: Deps,
	params: {
		orgId: string;
		machineName: string;
		account: string;
		device?: { id: string; key: string };
		at?: string;
	},
): Promise<string | null> {
	if (!params.device) {
		const held = await findMachineDeviceForName(deps.db, params);
		if (!held) return null;
		return held.revokedAt
			? `${MACHINE_DEVICE_REVOKED_MESSAGE}. Link it again from the Tedix Desktop app`
			: `${params.machineName} is a linked Mac; only its own runner, with its device key, may claim its calls`;
	}
	const row = await getMachineDevice(deps.db, {
		orgId: params.orgId,
		deviceId: params.device.id,
	});
	if (
		!row ||
		!timingSafeEqual(await machineDeviceKeyHash(params.device.key), row.keyHash)
	)
		return "This device key is not valid for this organization";
	if (row.revokedAt)
		return `${MACHINE_DEVICE_REVOKED_MESSAGE}. Link it again from the Tedix Desktop app`;
	if (row.nameKey !== params.machineName.trim().toLowerCase())
		return `This Mac is linked as ${row.name}; claim under that name`;
	if (row.ownerAccount !== params.account)
		return "This Mac was linked by another account; sign the runner in as the person who linked it";
	await touchMachineDevice(deps.db, {
		orgId: params.orgId,
		deviceId: row.id,
		at: params.at ?? new Date().toISOString(),
	}).catch(() => {});
	return null;
}

/** True while the device is linked and not revoked. */
export async function machineDeviceActive(
	deps: Pick<BaseContext, "db">,
	params: { orgId: string; deviceId: string },
): Promise<boolean> {
	const row = await getMachineDevice(deps.db, params);
	return Boolean(row && !row.revokedAt);
}

/** Closes the revoked Mac's open connection; its next claim is refused. */
export async function disconnectMachineDevice(
	env: unknown,
	machine: { orgId: string; machineName: string },
): Promise<void> {
	try {
		await machineConnectionStub(env, machine)?.disconnect();
	} catch {
		// The connection's next round checks the device and closes itself.
	}
}

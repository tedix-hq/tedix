import { computer } from "./computer";
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import {
	LinkMachineDeviceResultSchema,
	ListMachineDevicesResultSchema,
} from "@tedix/api-contract/schemas/machines";
import {
	findLocalMachineDevice,
	type LinkedMachineDevice,
	machineDevicesFile,
	machineDeviceStatusFile,
	readLinkedMachineDevices,
	readMachineDeviceStatuses,
} from "@tedix/api-contract/utils/local-machine-devices";
import { servingRunner, readRunners } from "./runners-file";
import { configDir } from "./shell";

/** What Settings may show of the link: never the key. */
export function linkedMacView(organization: string) {
	const linked = findLocalMachineDevice(configDir(), organization);
	return (
		linked && {
			name: linked.device.name,
			linkedAt: linked.device.linkedAt,
			lastSeenAt: linked.status?.lastSeenAt ?? null,
		}
	);
}

/** Refresh only the local device verified by the signed-in organization's list. */
export async function refreshLinkedMac(
	request: (script: string) => Promise<unknown>,
): Promise<void> {
	const directory = configDir();
	const path = machineDevicesFile(directory);
	if (!readLinkedMachineDevices(path).length) return;
	const answer = await request(
		`fetch("/api/rpc/machines/listDevices", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: '{"json":{}}',
			signal: AbortSignal.timeout(5000),
		}).then(async (response) => response.ok ? (await response.json()).json : null)`,
	);
	const parsed = ListMachineDevicesResultSchema.safeParse(answer);
	if (!parsed.success || !parsed.data.organization) return;
	const { organization, devices } = parsed.data;
	const local = readLinkedMachineDevices(path);
	const deviceFor = (selector: string | null) =>
		devices.find((device) =>
			local.some(
				(entry) =>
					entry.organizationId === selector &&
					entry.deviceId === device.deviceId,
			),
		);
	const device =
		deviceFor(organization.id) ?? deviceFor(organization.descopeTenantId);
	if (!device) return;
	const statuses = readMachineDeviceStatuses(directory);
	const status = {
		deviceId: device.deviceId,
		organizationId: organization.id,
		descopeTenantId: organization.descopeTenantId,
		lastSeenAt: device.lastSeenAt,
	};
	const kept = statuses.filter(
		(entry) =>
			entry.organizationId !== status.organizationId &&
			(!status.descopeTenantId ||
				entry.descopeTenantId !== status.descopeTenantId),
	);
	const next = [...kept, status];
	if (JSON.stringify(statuses) !== JSON.stringify(next))
		writePrivateJson(machineDeviceStatusFile(directory), next);
}

/** The name the runner reports for this Mac today. */
export function thisMacName(): string {
	return (
		(
			servingRunner(readRunners())?.machineName ??
			hostname().split(".")[0] ??
			""
		)
			.trim()
			.slice(0, 100) || computer
	);
}

const LINK_TIMEOUT_MS = 30_000;

/**
 * Links this Mac through the signed-in Tedix OS page, so the link is made
 * under that person's session and organization, and saves the device key
 * for the runner. `request` runs the call in the page.
 */
export async function linkThisMac(
	request: (script: string) => Promise<unknown>,
	name = thisMacName(),
	timeoutMs = LINK_TIMEOUT_MS,
): Promise<LinkedMachineDevice> {
	const answer = (await request(
		`fetch("/api/rpc/machines/linkDevice", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: ${JSON.stringify(JSON.stringify({ json: { name } }))},
			signal: AbortSignal.timeout(${Math.floor(timeoutMs)}),
		}).then(
			async (response) => ({ ok: response.ok, body: await response.json().catch(() => null) }),
			(error) => ({ ok: false, timedOut: error?.name === "TimeoutError" }),
		)`,
	)) as {
		ok?: boolean;
		timedOut?: boolean;
		body?: { json?: unknown } | null;
	};
	if (answer?.timedOut)
		throw new Error(
			`Tedix did not answer in time, so this ${computer} was not linked. Check your connection and try again.`,
		);
	if (!answer?.ok) {
		const message = (answer?.body?.json as { message?: unknown } | undefined)
			?.message;
		throw new Error(
			typeof message === "string"
				? message.slice(0, 300)
				: `Tedix could not link this ${computer}. Check that you are signed in.`,
		);
	}
	const parsed = LinkMachineDeviceResultSchema.safeParse(answer.body?.json);
	if (!parsed.success)
		throw new Error(
			"Tedix answered in a way this app does not understand. Update the app and try again.",
		);
	const linked = parsed.data;
	const entry: LinkedMachineDevice = {
		organizationId: linked.organizationId,
		deviceId: linked.device.deviceId,
		key: linked.key,
		name: linked.device.name,
		linkedAt: linked.device.linkedAt,
	};
	const directory = configDir();
	const path = machineDevicesFile(directory);
	const previous = findLocalMachineDevice(directory, entry.organizationId);
	const devices = [
		...readLinkedMachineDevices(path).filter(
			(device) =>
				device.organizationId !== entry.organizationId &&
				device.deviceId !== previous?.device.deviceId,
		),
		entry,
	];
	writePrivateJson(path, { devices });
	return entry;
}

function writePrivateJson(path: string, value: unknown): void {
	writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, "\t")}\n`, {
		mode: 0o600,
	});
	chmodSync(`${path}.tmp`, 0o600);
	renameSync(`${path}.tmp`, path);
}

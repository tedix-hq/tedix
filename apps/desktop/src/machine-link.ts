import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { LinkMachineDeviceResultSchema } from "@tedix/api-contract/schemas/machines";
import { servingRunner, readRunners } from "./runners-file";
import { configDir } from "./shell";

/**
 * This Mac's link to an organization: made here, by the person signed in to
 * Tedix in this app. The runner that serves machine tools reads the same file
 * and claims calls with the device key; Tedix OS lists the Mac under
 * Computers, where it can be revoked.
 */
export interface LinkedMac {
	organizationId: string;
	deviceId: string;
	key: string;
	name: string;
	linkedAt: string;
}

export const linkedMacsPath = () => join(configDir(), "machine-devices.json");

export function readLinkedMacs(path = linkedMacsPath()): LinkedMac[] {
	try {
		const devices = (
			JSON.parse(readFileSync(path, "utf8")) as { devices?: unknown }
		).devices;
		return Array.isArray(devices)
			? devices.filter(
					(entry): entry is LinkedMac =>
						typeof entry?.organizationId === "string" &&
						typeof entry.deviceId === "string" &&
						typeof entry.key === "string" &&
						typeof entry.name === "string" &&
						typeof entry.linkedAt === "string",
				)
			: [];
	} catch {
		return [];
	}
}

/** What Settings may show of the link: never the key. */
export function linkedMacView(
	organization: string,
): { name: string; linkedAt: string } | undefined {
	const entry = readLinkedMacs().find(
		(device) => device.organizationId === organization,
	);
	return entry ? { name: entry.name, linkedAt: entry.linkedAt } : undefined;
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
			.slice(0, 100) || "Mac"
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
): Promise<LinkedMac> {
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
			"Tedix did not answer in time, so this Mac was not linked. Check your connection and try again.",
		);
	if (!answer?.ok) {
		const message = (answer?.body?.json as { message?: unknown } | undefined)
			?.message;
		throw new Error(
			typeof message === "string"
				? message.slice(0, 300)
				: "Tedix could not link this Mac. Check that you are signed in.",
		);
	}
	const parsed = LinkMachineDeviceResultSchema.safeParse(answer.body?.json);
	if (!parsed.success)
		throw new Error(
			"Tedix answered in a way this app does not understand. Update the app and try again.",
		);
	const linked = parsed.data;
	const entry: LinkedMac = {
		organizationId: linked.organizationId,
		deviceId: linked.device.deviceId,
		key: linked.key,
		name: linked.device.name,
		linkedAt: linked.device.linkedAt,
	};
	const path = linkedMacsPath();
	const devices = [
		...readLinkedMacs(path).filter(
			(device) => device.organizationId !== entry.organizationId,
		),
		entry,
	];
	writeFileSync(`${path}.tmp`, `${JSON.stringify({ devices }, null, "\t")}\n`, {
		mode: 0o600,
	});
	chmodSync(`${path}.tmp`, 0o600);
	renameSync(`${path}.tmp`, path);
	return entry;
}

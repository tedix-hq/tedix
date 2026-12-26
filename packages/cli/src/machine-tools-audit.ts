import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	renameSync,
	statSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** Rotate at this size, keeping one older file beside the current one. */
const MAX_AUDIT_BYTES = 2 * 1024 * 1024;
const MAX_AUDIT_ERROR_BYTES = 2_000;

export interface MachineToolAuditRecord {
	callId: string;
	tool: string;
	/** SHA-256 of the input JSON: the input itself stays in Tedix. */
	inputSha256: string;
	write: boolean;
	/** Who asked for the call: a tedi or a member, by id. */
	requestedBy?: { type: "user" | "tedi"; id: string };
	ok: boolean;
	startedAt: string;
	durationMs: number;
	error?: string;
}

export function machineToolAuditPath(configDir: string) {
	return join(configDir, "machine-tools", "audit.jsonl");
}

/**
 * While this file exists the machine answers no new call: each one it is
 * handed fails at once, so the caller learns it is paused. The desktop app's
 * Pause remote requests control writes it and Resume removes it.
 */
export function machineToolsPausePath(configDir: string) {
	return join(configDir, "machine-tools", "paused.json");
}

export function machineToolsPaused(configDir: string) {
	return existsSync(machineToolsPausePath(configDir));
}

export const MACHINE_TOOLS_PAUSED_MESSAGE =
	"The owner paused remote requests on this computer. Ask them to choose Resume remote requests in the Tedix app";

export function machineToolInputHash(input: unknown) {
	return createHash("sha256")
		.update(JSON.stringify(input ?? null))
		.digest("hex");
}

function truncateAuditError(error: string) {
	let bytes = 0;
	let end = 0;
	for (const character of error) {
		// Count JSON escapes and UTF-8 bytes, excluding the surrounding quotes.
		bytes += Buffer.byteLength(JSON.stringify(character)) - 2;
		if (bytes > MAX_AUDIT_ERROR_BYTES) break;
		end += character.length;
	}
	return error.slice(0, end);
}

/**
 * A local record of every call this machine answered, so its owner can see
 * what a tedi or person ran here without asking Tedix. The call id matches
 * `tedix machines calls` and the gateway change ledger.
 */
export function appendMachineToolAudit(
	path: string,
	record: MachineToolAuditRecord,
) {
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		try {
			if (statSync(path).size > MAX_AUDIT_BYTES) renameSync(path, `${path}.1`);
		} catch {
			// No file yet.
		}
		const error =
			record.error === undefined ? undefined : truncateAuditError(record.error);
		appendFileSync(path, `${JSON.stringify({ ...record, error })}\n`, {
			mode: 0o600,
		});
	} catch {
		// The audit is best effort; it must never stop an answer.
	}
}

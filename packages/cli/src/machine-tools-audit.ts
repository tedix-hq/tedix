import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** Rotate at this size, keeping one older file beside the current one. */
const MAX_AUDIT_BYTES = 2 * 1024 * 1024;

export interface MachineToolAuditRecord {
	callId: string;
	tool: string;
	/** SHA-256 of the input JSON: the input itself stays in Tedix. */
	inputSha256: string;
	write: boolean;
	ok: boolean;
	startedAt: string;
	durationMs: number;
	error?: string;
}

export function machineToolAuditPath(configDir: string) {
	return join(configDir, "machine-tools", "audit.jsonl");
}

export function machineToolInputHash(input: unknown) {
	return createHash("sha256")
		.update(JSON.stringify(input ?? null))
		.digest("hex");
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
			if (statSync(path).size > MAX_AUDIT_BYTES)
				renameSync(path, `${path}.1`);
		} catch {
			// No file yet.
		}
		appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	} catch {
		// The audit is best effort; it must never stop an answer.
	}
}

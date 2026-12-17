import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

/** One call this Mac answered, as the CLI's machine-tools audit records it. */
export interface MachineToolActivity {
	callId: string;
	tool: string;
	write: boolean;
	ok: boolean;
	startedAt: string;
	durationMs: number;
	error?: string;
	/** Absent for calls recorded by a CLI that did not know who asked. */
	requestedBy?: { type: "user" | "tedi"; id: string };
}

const SHOWN_CALLS = 20;
const TAIL_BYTES = 64 * 1024;

/** The CLI logs calls here, and Desktop logs pause and resume. */
export function machineToolAuditFile(dir: string): string {
	return join(dir, "machine-tools", "audit.jsonl");
}

/** While this file exists the CLI answers no machine tool call. */
export function machineToolsPauseFile(dir: string): string {
	return join(dir, "machine-tools", "paused.json");
}

export function machineToolsPaused(dir: string): boolean {
	return existsSync(machineToolsPauseFile(dir));
}

export function setMachineToolsPaused(dir: string, paused: boolean): void {
	const file = machineToolsPauseFile(dir);
	if (existsSync(file) === paused) return;

	const at = new Date().toISOString();
	const by = "desktop";
	if (paused) {
		mkdirSync(join(dir, "machine-tools"), { recursive: true, mode: 0o700 });
		writeFileSync(file, `${JSON.stringify({ pausedAt: at, by })}\n`, {
			mode: 0o600,
		});
	} else {
		rmSync(file, { force: true });
	}
	appendFileSync(
		machineToolAuditFile(dir),
		`${JSON.stringify({ kind: paused ? "pause" : "resume", at, by })}\n`,
		{ mode: 0o600 },
	);
}

export function parseMachineToolActivity(text: string): MachineToolActivity[] {
	const calls: MachineToolActivity[] = [];
	for (const line of text.split("\n").reverse()) {
		if (calls.length >= SHOWN_CALLS) break;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			// The first line of a tail read may be cut.
			continue;
		}
		// Pause and resume records have no call fields and stay out of this list.
		if (
			!isRecord(record) ||
			typeof record.callId !== "string" ||
			typeof record.tool !== "string" ||
			typeof record.startedAt !== "string"
		)
			continue;
		const by = record.requestedBy;
		calls.push({
			callId: record.callId,
			tool: record.tool,
			write: record.write === true,
			ok: record.ok === true,
			startedAt: record.startedAt,
			durationMs: typeof record.durationMs === "number" ? record.durationMs : 0,
			...(typeof record.error === "string" ? { error: record.error } : {}),
			...(isRecord(by) &&
			(by.type === "user" || by.type === "tedi") &&
			typeof by.id === "string"
				? { requestedBy: { type: by.type, id: by.id } }
				: {}),
		});
	}
	return calls;
}

/** The newest calls first, read from the end of the audit file. */
export async function readMachineToolActivity(
	dir: string,
): Promise<MachineToolActivity[]> {
	try {
		const file = await open(machineToolAuditFile(dir));
		try {
			const { size } = await file.stat();
			const length = Math.min(size, TAIL_BYTES);
			const { buffer } = await file.read(
				Buffer.alloc(length),
				0,
				length,
				size - length,
			);
			return parseMachineToolActivity(buffer.toString("utf8"));
		} finally {
			await file.close();
		}
	} catch {
		return [];
	}
}

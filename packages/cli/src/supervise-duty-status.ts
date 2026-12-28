import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { configDir } from "./supervise-runtime";

export const DUTY_STATUS_FILE = "supervisor-duties-status.json";
export const RUNNER_DISABLED_PROBLEM = "Runner disabled on this machine";
const timestamp = z.iso.datetime();
const dutySchema = z.object({
	id: z.string().min(1),
	kind: z.enum(["service", "task"]),
	workspace: z.string().min(1),
	organization: z.string().min(1),
	executor: z.string().min(1),
	state: z.enum(["running", "waiting", "stopped", "failed", "unknown"]),
	observedAt: timestamp,
	policyCheck: z
		.object({ revision: z.number().int().positive(), checkedAt: timestamp })
		.optional(),
	lastRunAt: timestamp.nullable(),
	lastExitAt: timestamp.nullable(),
	lastExitCode: z.number().int().nullable(),
	lastExecutor: z.string().nullable(),
	restarts: z.array(z.number().finite()),
	exits: z.array(z.number().finite()),
	retryAt: timestamp.nullable(),
	lastProblem: z.string().max(500).nullable(),
	lastExitStderr: z.string().max(400).nullable().optional(),
	problemSince: timestamp.nullable().optional(),
});
const fileSchema = z.object({
	version: z.literal(1),
	duties: z.array(dutySchema),
});
export type SupervisorDutyStatus = z.infer<typeof dutySchema>;

export function dutyProblemText(duty: SupervisorDutyStatus): string {
	return [duty.lastProblem, duty.lastExitStderr].filter(Boolean).join(" — ");
}

export function readDutyStatuses(
	env: NodeJS.ProcessEnv,
): SupervisorDutyStatus[] {
	const path = join(configDir(env), DUTY_STATUS_FILE);
	return existsSync(path)
		? fileSchema.parse(JSON.parse(readFileSync(path, "utf8"))).duties
		: [];
}

/**
 * Best-effort read for `tedix status`: salvages complete duty entries when the
 * status file was truncated or NUL-padded mid-write without throwing a JSON
 * parse error, while leaving `readDutyStatuses` strict for supervisor writes.
 */
export function readAvailableDutyStatuses(
	env: NodeJS.ProcessEnv,
): SupervisorDutyStatus[] {
	const path = join(configDir(env), DUTY_STATUS_FILE);
	if (!existsSync(path)) return [];
	let raw: string;
	try {
		raw = readFileSync(path, "utf8").replace(/\0+$/g, "");
	} catch {
		return [];
	}
	if (!raw.trim()) return [];
	try {
		const parsed = fileSchema.safeParse(JSON.parse(raw));
		if (parsed.success) return parsed.data.duties;
	} catch {
		// Fall through to recover any complete duty objects before a truncated tail.
	}
	const dutiesIdx = raw.indexOf('"duties"');
	const arrayStart = dutiesIdx >= 0 ? raw.indexOf("[", dutiesIdx) : -1;
	if (arrayStart < 0) return [];
	const recovered: SupervisorDutyStatus[] = [];
	let depth = 0;
	let objStart = -1;
	let inString = false;
	let escaped = false;
	for (let i = arrayStart + 1; i < raw.length; i++) {
		const ch = raw[i]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === "{") {
			if (depth === 0) objStart = i;
			depth++;
		} else if (ch === "}") {
			depth--;
			if (depth === 0 && objStart >= 0) {
				try {
					const parsed = dutySchema.safeParse(
						JSON.parse(raw.slice(objStart, i + 1)),
					);
					if (parsed.success) recovered.push(parsed.data);
				} catch {
					// Ignore malformed entry.
				}
				objStart = -1;
			}
		} else if (ch === "]" && depth === 0) {
			break;
		}
	}
	return recovered;
}

/** The supervisor is the sole writer; read/merge/write stays synchronous across its duties. */
export function recordDutyStatus(
	env: NodeJS.ProcessEnv,
	identity: Pick<
		SupervisorDutyStatus,
		"id" | "kind" | "workspace" | "organization" | "executor"
	>,
	update: Partial<Omit<SupervisorDutyStatus, keyof typeof identity>>,
	now: number,
	log: (line: string) => void = console.warn,
): SupervisorDutyStatus {
	const dir = configDir(env);
	const path = join(dir, DUTY_STATUS_FILE);
	let duties: SupervisorDutyStatus[];
	try {
		duties = readDutyStatuses(env);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		const backup = `${path}.corrupt-${now}-${randomUUID()}`;
		renameSync(path, backup);
		log(`Moved duty status with invalid JSON to ${basename(backup)}`);
		duties = [];
	}
	const index = duties.findIndex((duty) => duty.id === identity.id);
	const previous = duties[index];
	const problem =
		update.lastProblem === undefined
			? previous?.lastProblem
			: update.lastProblem;
	const recent = (values: number[]) =>
		values.filter((at) => at <= now && now - at < 3_600_000).slice(-1000);
	const restarts = [...(update.restarts ?? previous?.restarts ?? [])];
	if (
		identity.kind === "service" &&
		update.lastRunAt &&
		previous?.lastRunAt &&
		update.lastRunAt > previous.lastRunAt
	)
		restarts.push(Date.parse(update.lastRunAt));
	const duty = dutySchema.parse({
		state: "unknown",
		lastRunAt: null,
		lastExitAt: null,
		lastExitCode: null,
		lastExecutor: null,
		retryAt: null,
		lastProblem: null,
		...previous,
		...identity,
		...(update.lastProblem !== undefined ? { lastExitStderr: null } : {}),
		...update,
		observedAt: new Date(now).toISOString(),
		problemSince: problem
			? previous?.lastProblem
				? (previous.problemSince ?? previous.observedAt)
				: new Date(now).toISOString()
			: null,
		restarts: recent(restarts),
		exits: recent(update.exits ?? previous?.exits ?? []),
	});
	if (index < 0) duties.push(duty);
	else duties[index] = duty;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	writeFileSync(tmp, JSON.stringify({ version: 1, duties }), {
		mode: 0o600,
	});
	renameSync(tmp, path);
	return duty;
}

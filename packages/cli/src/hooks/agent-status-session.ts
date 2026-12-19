import { execFileSync } from "node:child_process";
import {
	closeSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, normalize } from "node:path";
import { isHostSessionId } from "@tedix/api-contract/utils/host-session-id";
import { resolveAgentContext } from "../agent-context";
import { baseDir } from "./agent-status-files";
import {
	classifyStop,
	oneLine,
	type Outcome,
	permissionSummary,
	SUMMARY_LIMIT,
	textOf,
} from "./agent-status-text";
import { isObject, type JsonObject } from "./hook-json";

export const LABEL_LIMIT = 120;
/** Tail of a Claude Code transcript searched for its latest `/rename` title. */
export const TRANSCRIPT_TAIL = 512 * 1024;
/** Tail of the Codex session index searched for a thread name. */
const CODEX_INDEX_TAIL = 1024 * 1024;

/** Project and current Work item of a session, from the local binding. */
export interface SessionBinding {
	projectId?: string;
	workItemId?: string;
}

/**
 * Map a host event to [state, summary]; undefined means the event is ignored.
 * `supervisorContinued` marks a Stop the supervisor auto-continued: the session
 * keeps working and is never reported as waiting on its owner.
 */
export function transition(
	event: JsonObject,
	{ supervisorContinued = false }: { supervisorContinued?: boolean } = {},
	env: NodeJS.ProcessEnv = {},
): Outcome | undefined {
	const name = event.hook_event_name;
	if (name === "UserPromptSubmit" || name === "PostToolUse")
		return ["working", "Working"];
	if (name === "PermissionRequest") {
		return ["needs_you", permissionSummary(event, harnessOf(event, env))];
	}
	if (name === "Notification") {
		if (
			["permission_prompt", "elicitation_dialog"].includes(
				event.notification_type,
			)
		)
			return [
				"needs_you",
				oneLine(event.message || "Waiting for your input", SUMMARY_LIMIT),
			];
		return undefined;
	}
	if (name === "StopFailure") {
		const error = textOf(event.error) || "Turn failed";
		const details = textOf(event.error_details || event.details);
		return [
			"error",
			oneLine(details ? `${error}: ${details}` : error, SUMMARY_LIMIT),
		];
	}
	if (name === "Stop") {
		if (event.stop_hook_active) return undefined;
		if (supervisorContinued) return ["working", "Continued by supervisor"];
		return classifyStop(event.last_assistant_message);
	}
	if (name === "SessionEnd")
		return [
			"ended",
			oneLine(
				typeof event.reason === "string"
					? `Session ended (${event.reason})`
					: "Session ended",
				SUMMARY_LIMIT,
			),
		];
	return undefined;
}

export function harnessOf(event: JsonObject, env: NodeJS.ProcessEnv): string {
	if (env.TEDIX_HOOK_HOST === "devin" || env.DEVIN_PROJECT_DIR) return "devin";
	if (env.TEDIX_HOOK_HOST === "opencode") return "opencode";
	if (env.TEDIX_HOOK_HOST === "antigravity") return "antigravity";
	if (env.TEDIX_HOOK_HOST === "cursor") return "cursor";
	if (
		(event.turn_id !== undefined && event.turn_id !== null) ||
		env.CODEX_THREAD_ID ||
		env.CODEX_SESSION_ID
	)
		return "codex";
	// Codex SessionEnd carries no turn_id. Its transcript is a `rollout-*.jsonl`
	// file, or null for a side thread Codex never saves; Claude Code always
	// names a `<session>.jsonl` transcript.
	const transcript = event.transcript_path;
	return transcript === null ||
		(typeof transcript === "string" &&
			/^rollout-.*\.jsonl$/.test(basename(transcript)))
		? "codex"
		: "claude-code";
}

export function labelFor(cwd: unknown, fallback: string): string {
	const directory = typeof cwd === "string" && cwd ? cwd : fallback;
	let folder = basename(normalize(directory)) || directory;
	try {
		const lines = execFileSync(
			"git",
			["-C", directory, "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000 },
		)
			.split(/\r?\n/)
			.filter(Boolean);
		if (lines.length === 2) {
			folder = basename(lines[0]!) || folder;
			return oneLine(`${folder} · ${lines[1]}`, LABEL_LIMIT);
		}
	} catch {
		// Outside a repository: the folder name is the label.
	}
	return oneLine(folder, LABEL_LIMIT);
}

/** The session's bound project and Work item; empty when unbound or unreadable. */
export function sessionBinding(
	cwd: string,
	sessionId: string,
	env: NodeJS.ProcessEnv,
): SessionBinding {
	if (!isHostSessionId(sessionId)) return {};
	try {
		const context = resolveAgentContext({
			cwd,
			sessionId,
			env,
			configDir: baseDir(env),
			allowDefault: true,
		});
		if (context.status !== "bound") return {};
		return { projectId: context.projectId, workItemId: context.workItemId };
	} catch {
		return {};
	}
}

/** Lines of the last `limit` bytes of a file, newest first; [] when unreadable. */
export function tailLines(path: string, limit: number): string[] {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const size = fstatSync(fd).size;
		const length = Math.min(size, limit);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		return buffer.toString("utf8").split(/\r?\n/).reverse();
	} catch {
		return [];
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function lastJson(
	lines: string[],
	marker: string,
	pick: (row: JsonObject) => unknown,
): string | undefined {
	for (const line of lines) {
		if (!line.includes(marker)) continue;
		try {
			const row: unknown = JSON.parse(line);
			const value = isObject(row) ? pick(row) : undefined;
			if (typeof value === "string" && value.trim()) return value;
		} catch {
			// A partial first line of the tail or a malformed row.
		}
	}
	return undefined;
}

/**
 * An explicit lane label, the host's saved name, or the prompt's first heading.
 */
export function sessionName(
	event: JsonObject,
	harness: string,
	env: NodeJS.ProcessEnv,
): string | undefined {
	if (env.TEDIX_LANE_LABEL?.trim()) return env.TEDIX_LANE_LABEL.trim();
	const heading =
		typeof event.prompt === "string"
			? /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(event.prompt)?.[1]
			: undefined;
	if (harness === "codex") {
		const index = join(
			env.CODEX_HOME || join(homedir(), ".codex"),
			"session_index.jsonl",
		);
		return (
			lastJson(tailLines(index, CODEX_INDEX_TAIL), event.session_id, (row) =>
				row.id === event.session_id ? row.thread_name : undefined,
			) ?? heading
		);
	}
	if (typeof event.transcript_path !== "string" || !event.transcript_path)
		return heading;
	return (
		lastJson(
			tailLines(event.transcript_path, TRANSCRIPT_TAIL),
			"custom-title",
			(row) => (row.type === "custom-title" ? row.customTitle : undefined),
		) ?? heading
	);
}

export function readState(path: string): JsonObject | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return isObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function writeState(path: string, record: JsonObject): void {
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
	renameSync(temporary, path);
}

/** Atomically consume a marker file; true when it existed. */
export function consume(path: string): boolean {
	try {
		rmSync(path);
		return true;
	} catch {
		return false;
	}
}

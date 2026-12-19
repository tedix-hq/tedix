import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type JsonObject, isObject } from "./hook-json";

export function stateDir(env: NodeJS.ProcessEnv): string {
	const path = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"decision-capture",
	);
	mkdirSync(path, { recursive: true, mode: 0o700 });
	return path;
}

export interface TurnState extends JsonObject {
	requestId?: string;
	version?: number;
	token?: string;
	pending?: string;
	host?: string;
	/** The question's redacted message tail, for labelling the reply. */
	turnText?: string;
}

export function writeState(path: string, value: JsonObject): void {
	const temporary = `${path}.${randomUUID().replaceAll("-", "")}.tmp`;
	writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
	try {
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

/** Atomic rename: exactly one hook process owns whatever the file held. */
export function claim(path: string): TurnState | undefined {
	const claimed = `${path.replace(/\.[^./]*$/, "")}.${randomUUID().replaceAll("-", "")}.claimed`;
	try {
		renameSync(path, claimed);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const value: unknown = JSON.parse(readFileSync(claimed, "utf8"));
		return isObject(value) ? value : undefined;
	} catch {
		return undefined;
	} finally {
		rmSync(claimed, { force: true });
	}
}

export function early(state: string): string {
	return state.replace(/\.json$/, ".early");
}

/** Replies that failed to upload twice, kept until delivered or expired. */
export function owed(state: string): string {
	return state.replace(/\.json$/, ".owed.json");
}

/**
 * The chat's latest open question ({requestId, token, host}), kept beside the
 * claimable turn state so the prompt hook and the wake hook can find it
 * without claiming it.
 */
export function questionPath(state: string): string {
	return state.replace(/\.json$/, ".question.json");
}

/**
 * Whether this chat's newest question had a tedi draft queued:
 * {requestId, status: "queued" | "none"}. Codex's `await-input` waits on it.
 */
export function draftStatusPath(state: string): string {
	return state.replace(/\.json$/, ".draft.json");
}

/**
 * The last question whose auto-delivered draft was handed to the agent, by ID
 * only: {requestId, draftId, count}. `count` is the consecutive auto
 * deliveries since the user last typed a reply; a typed reply clears it.
 */
export function autoDeliveryPath(state: string): string {
	return state.replace(/\.json$/, ".auto.json");
}

/** How an answer reached its session (the server's `via`). */
export type DeliveryVia =
	| "hook"
	| "supervisor_resume"
	| "codex_queue"
	| "codex_resume"
	| "prompt_context"
	| "handoff";

/**
 * A chat's host and working directory, rewritten at each turn end, so the
 * supervisor knows where a session lives after its question files are gone.
 */
export function sessionPath(state: string): string {
	return state.replace(/\.json$/, ".session.json");
}

export function recordLocalSession(
	env: NodeJS.ProcessEnv,
	session: string,
	host: string,
	cwd: string,
): void {
	const nativeSession =
		host === "opencode"
			? env.OPENCODE_SESSION_ID
			: host === "devin"
				? env.DEVIN_SESSION_ID
				: undefined;
	writeState(sessionPath(captureStatePath(env, session)), {
		host,
		cwd,
		...(nativeSession?.toLowerCase() === session ? { nativeSession } : {}),
	});
}

/** Answers handed to the session and awaiting its next turn end: {responseIds}. */
export function deliveredPath(state: string): string {
	return state.replace(/\.json$/, ".delivered.json");
}

/** Remember delivered answers so the session's next turn end acknowledges them. */
export function rememberDelivered(
	state: string,
	responseIds: string[],
	via: DeliveryVia,
): void {
	try {
		const previous = peek(deliveredPath(state));
		const known = Array.isArray(previous?.responseIds)
			? previous.responseIds.filter(
					(id: unknown): id is string => typeof id === "string",
				)
			: [];
		writeState(deliveredPath(state), {
			responseIds: [...new Set([...known, ...responseIds])].slice(-50),
			via,
		});
	} catch {
		// Acknowledgement is best effort.
	}
}

/** Read a small local JSON object without claiming it; undefined when absent or malformed. */
export function peek(path: string): JsonObject | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return isObject(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Host re-entries that arrive through the prompt hook but were not typed by the user. */
const SYSTEM_PROMPT =
	/^\s*(?:<heartbeat|<task-notification>|<system-reminder>|\[SYSTEM NOTIFICATION|<local-command-|<command-name>|<bash-(?:input|stdout)>|<codex_internal_context|Tedix [^\n]{1,120}? replied for the user \((?:auto,|delegated answer;)|The user replied in Tedix OS\b)/;

/** True for a prompt the user typed, not a host re-entry or a Tedix auto reply. */
export function typedPrompt(prompt: unknown): prompt is string {
	return (
		typeof prompt === "string" && !!prompt.trim() && !SYSTEM_PROMPT.test(prompt)
	);
}

/**
 * Claim the open turn before any network call, so a fast next Stop cannot
 * close the request this reply is about to answer. Returns "early" when the
 * question is still being created and the reply was kept for the turn end.
 */
export function claimReply(
	event: JsonObject,
	state: string,
): "early" | [string, TurnState] | undefined {
	const prompt = event.prompt;
	if (!typedPrompt(prompt)) return undefined;
	const current = claim(state);
	if (!current) return undefined;
	if (current.pending) {
		writeState(early(state), { token: current.pending, prompt });
		return "early";
	}
	return [prompt, current];
}

/** The state file for one chat; exported so tests can drive a concurrent reply. */
export function captureStatePath(
	env: NodeJS.ProcessEnv,
	session: string,
): string {
	return join(stateDir(env), `${session}.json`);
}

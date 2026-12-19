/**
 * Shared plumbing for `tedix hooks`: bounded host-event parsing and chat
 * identity checks. Read hooks handle host metadata only.
 */
import { isHostSessionId } from "@tedix/api-contract/utils/host-session-id";
import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { resolveAgentContext } from "../agent-context";
import type { ReadJson } from "./cli-json-read";
import { UUID } from "./hook-identifiers";
import { isObject, type JsonObject } from "./hook-json";

export interface HookDeps {
	env: NodeJS.ProcessEnv;
	/** Raw host event text (already bounded by the caller). */
	stdin: string;
	cwd: string;
	read: ReadJson;
	write: (line: string) => void;
	/** Best-effort measurement after model-visible output, never an authority read. */
	deferRead?: (args: string[], input: string) => void;
	now?: () => Date;
	/** Current Git branch of a directory, or "" when unknown. */
	branch?: (cwd: string) => string;
}

/** Parse the host event and its single, normalized chat identity. */
export function hostEvent(
	raw: string,
	env: NodeJS.ProcessEnv,
	limit: number,
	options: { requireIdentity?: boolean } = {},
): { event: JsonObject; session: string | undefined } {
	if (raw.length > limit) throw new Error("host event too large");
	const event: unknown = raw ? JSON.parse(raw) : {};
	if (!isObject(event)) throw new Error("unexpected host event");
	const identities = [
		event.session_id,
		env.CODEX_SESSION_ID,
		env.CODEX_THREAD_ID,
	].filter((value) => value !== undefined && value !== null);
	if (
		(options.requireIdentity && !identities.length) ||
		identities.some(
			(value) =>
				typeof value !== "string" ||
				!(env.TEDIX_HOOK_HOST === "devin" || env.TEDIX_HOOK_HOST === "opencode"
					? isHostSessionId(value)
					: UUID.test(value)),
		) ||
		new Set(identities.map((value) => String(value).toLowerCase())).size > 1
	)
		throw new Error("missing, invalid or conflicting chat identity");
	return {
		event,
		session: identities.length
			? String(identities[0]).toLowerCase()
			: undefined,
	};
}

/**
 * True for a Codex side thread that Codex never saves: a prompt suggestion or
 * memory consolidation forked from a chat. It names no transcript, or its
 * parent's rollout, whose file name carries the parent's thread id rather
 * than its own. Callers have already established the event is from Codex.
 */
export function codexSideThread(event: JsonObject): boolean {
	const transcript = event.transcript_path;
	if (transcript === null) return true;
	if (typeof transcript !== "string" || typeof event.session_id !== "string")
		return false;
	const file = basename(transcript);
	return file.startsWith("rollout-") && !file.includes(event.session_id);
}

/**
 * True for a Claude Code background session (`claude agents`, `/bg`): it
 * reports CLAUDE_CODE_SESSION_ATTENDED=0, yet a person attaches and replies.
 * Its job directory is named after its own session id; a run launched from
 * one inherits the parent's directory and stays unattended.
 */
function claudeBackgroundSession(
	event: JsonObject,
	env: NodeJS.ProcessEnv,
): boolean {
	const job = env.CLAUDE_JOB_DIR ? basename(env.CLAUDE_JOB_DIR) : "";
	return (
		job.length >= 8 &&
		typeof event.session_id === "string" &&
		event.session_id.toLowerCase().startsWith(job.toLowerCase())
	);
}

/**
 * True for a run nobody is attending, so no question can be put to a person:
 * `claude -p` and the Agent SDK (CLAUDE_CODE_SESSION_ATTENDED=0, except a
 * background session), and `codex exec`, whose rollout transcript opens with
 * session_meta `"source":"exec"`. Dispatcher-created threads retain their
 * `tedix-lane-dispatcher` originator when resumed through exec, and Codex side
 * threads are also unattended (`codexSideThread`).
 */
export function unattendedRun(
	event: JsonObject,
	env: NodeJS.ProcessEnv,
): boolean {
	if (env.TEDIX_DEVIN_HEADLESS === "1") return true;
	if (
		env.CLAUDE_CODE_SESSION_ATTENDED === "0" &&
		!claudeBackgroundSession(event, env)
	)
		return true;
	const transcript = event.transcript_path;
	if (event.turn_id !== undefined && codexSideThread(event)) return true;
	if (
		event.turn_id === undefined ||
		typeof transcript !== "string" ||
		!isAbsolute(transcript) ||
		!transcript.endsWith(".jsonl")
	)
		return false;
	let head = "";
	try {
		const fd = openSync(transcript, "r");
		try {
			const buffer = Buffer.alloc(8192);
			head = buffer
				.subarray(0, readSync(fd, buffer, 0, buffer.length, 0))
				.toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
	const first = head.split("\n", 1)[0] ?? "";
	return (
		first.includes('"type":"session_meta"') &&
		(/"source":"exec"/.test(first) ||
			/"originator":"tedix-lane-dispatcher"/.test(first))
	);
}

/** Largest host event decision capture accepts. */
export const CAPTURE_EVENT_LIMIT = 4_194_304;

/**
 * True when `tedix hooks capture-stop` owns this chat's Stop status. Both Stop
 * hooks start together, so neither waits on a marker from the other: each
 * evaluates this same local opt-in (decision capture enabled for the bound
 * chat), and capture-stop claims Stop on exactly the condition below.
 */
export function captureOwnsStop(raw: string, env: NodeJS.ProcessEnv): boolean {
	try {
		const { event, session } = hostEvent(raw, env, CAPTURE_EVENT_LIMIT, {
			requireIdentity: true,
		});
		// Capture skips an unattended run, so the status hook keeps its Stop.
		if (unattendedRun(event, env)) return false;
		const binding = resolveAgentContext({
			sessionId: session!,
			allowDefault: true,
		});
		return binding.status === "bound" && binding.decisionCapture === true;
	} catch {
		return false;
	}
}

/**
 * Per-step timings on stderr when TEDIX_HOOK_TRACE is set (any non-empty
 * value), for profiling a hook against its host timeout. Names only, never
 * prompt text or read results.
 */
export function hookTrace(
	env: NodeJS.ProcessEnv,
	hook: string,
): <T>(step: string, work: Promise<T> | (() => Promise<T>)) => Promise<T> {
	const enabled = Boolean(env.TEDIX_HOOK_TRACE);
	const origin = Date.now();
	return async (step, work) => {
		const started = Date.now();
		let outcome = "ok";
		try {
			return await (typeof work === "function" ? work() : work);
		} catch (error) {
			outcome = `failed: ${String((error as Error).message ?? error).slice(0, 80)}`;
			throw error;
		} finally {
			if (enabled)
				process.stderr.write(
					`tedix hooks ${hook} trace: ${step} ${Date.now() - started}ms (at +${started - origin}ms) ${outcome}\n`,
				);
		}
	};
}

/** ISO-8601 UTC with second precision and an explicit offset. */
export function isoSeconds(date: Date, zulu = false): string {
	return date.toISOString().replace(/\.\d{3}Z$/, zulu ? "Z" : "+00:00");
}

/** True when `cwd` is the bound checkout root or inside it, after resolving symlinks. */
export function insideRoot(root: unknown, cwd: string): boolean {
	if (typeof root !== "string") throw new Error("missing checkout root");
	const resolved = realpathSync(root);
	const current = realpathSync(cwd);
	return (
		current === resolved ||
		current.startsWith(resolved.endsWith("/") ? resolved : `${resolved}/`)
	);
}

/** Read stdin, stopping once it exceeds `limit` characters' worth of bytes. */
export async function readBoundedStdin(limit: number): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	// UTF-8 needs at most four bytes per character; the character check follows.
	for await (const chunk of process.stdin) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		chunks.push(buffer);
		size += buffer.length;
		if (size > limit * 4) break;
	}
	return Buffer.concat(chunks).toString("utf8");
}

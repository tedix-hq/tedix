/**
 * Shared plumbing for `tedix hooks`: bounded host-event parsing, chat identity
 * checks and the CLI read seam. Hooks read host metadata only; prompt text is
 * never placed in a command argument, uploaded by the read hooks, logged or saved.
 */
import { spawn } from "node:child_process";
import type { DispatchReadTrace } from "../dispatch-read-trace";
import { isHostSessionId } from "@tedix/api-contract/utils/host-session-id";
import { McpNativeContextSchema } from "@tedix/api-contract/schemas/mcp-native-transport";
import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { resolveAgentContext } from "../agent-context";
import { selfCommand } from "../shared";
import { unwrapToolResult } from "../home-payload";

export const PROFILE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const UUID = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;
export const ORGANIZATION_PROBE = '{"name":"get_info","arguments":{}}';

export type JsonObject = Record<string, any>;

/**
 * One `tedix <args>` read that must return a JSON object; throws otherwise.
 * `input` goes to the child's stdin, so text never appears in its arguments.
 */
export type ReadJson = (
	args: string[],
	timeoutMs: number,
	input?: string,
	options?: ReadOptions,
) => Promise<JsonObject>;

/** Read authenticated context through the caller's already-selected gateway. */
export async function readOrganizationContext(
	read: ReadJson,
	command: string[],
	timeoutMs: number,
): Promise<{ organizationId: string }> {
	const info = unwrapToolResult(
		await read(
			[...command, "mcp", "call", "tools/call", "--params", ORGANIZATION_PROBE],
			timeoutMs,
		),
		"get_info",
	);
	if (!isObject(info)) throw new Error("missing live organization");
	const context = McpNativeContextSchema.parse(info.nativeContext);
	if (!UUID.test(context.organizationId))
		throw new Error("missing live organization");
	return { organizationId: context.organizationId };
}

export interface ReadOptions {
	trace?: DispatchReadTrace;
	/**
	 * The directory the read resolves its context from (the child's working
	 * directory). The caller's own working directory never changes: a
	 * `process.chdir` round trip made `getcwd` fail with EINTR under launchd.
	 */
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	includeErrorMessage?: boolean;
	/**
	 * Asked when the deadline elapses: milliseconds the child may still need
	 * because it is provably queued behind something outside its own request,
	 * such as the machine-wide gateway rate-limit cooldown. A positive answer
	 * re-arms the deadline once more; zero or less ends the read.
	 */
	deadlineGraceMs?: () => number;
	/** Hard ceiling on the whole read, grace included (default: no grace). */
	maxTimeoutMs?: number;
}

/** Bytes of the child's stderr a read failure message carries. */
export const HOOK_READ_STDERR_TAIL = 300;

export class CliReadError extends Error {
	constructor(
		message: string,
		readonly code?: string,
		readonly status?: number,
	) {
		super(message);
	}
}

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

export function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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

export const HOOK_READ_STDOUT_LIMIT = 4_194_304;

/** A deadline timer this late shows the reading process was not scheduled. */
const STALL_CREDIT_MIN_MS = 1_000;

/** The production child collector, also exercised with real fictional child streams. */
export function readJsonChild(
	command: string,
	args: string[],
	timeoutMs: number,
	input?: string,
	options: ReadOptions = {},
): Promise<JsonObject> {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
		return Promise.reject(new Error("Invalid CLI read timeout"));
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			env: {
				...(options.env ?? process.env),
				TEDIX_HOOK_READ: "1",
				...(options.trace ? { TEDIX_DISPATCH_READ_ID: options.trace.id } : {}),
			},
			...(options.cwd ? { cwd: options.cwd } : {}),
			detached: process.platform !== "win32",
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		options.trace?.mark("spawnedAt");
		child.once("spawn", () => options.trace?.mark("spawnObservedAt"));
		child.once("exit", () => options.trace?.mark("exitObservedAt"));
		let terminal = false,
			bytes = 0,
			stderr = Buffer.alloc(0);
		const chunks: Buffer[] = [];
		/** "Tedix CLI read failed (exit 1): <last stderr bytes>" */
		const failure = (how: string) => {
			const tail = stderr.toString("utf8").trim().replace(/\s+/g, " ");
			let diagnostic = tail;
			let code: string | undefined;
			let status: number | undefined;
			if (options.includeErrorMessage) {
				try {
					const value: unknown = JSON.parse(
						Buffer.concat(chunks, bytes).toString("utf8"),
					);
					if (
						isObject(value) &&
						isObject(value.error) &&
						typeof value.error.message === "string"
					) {
						diagnostic = JSON.stringify(value.error).slice(0, 1800);
						code =
							typeof value.error.code === "string"
								? value.error.code
								: undefined;
						status =
							typeof value.error.status === "number"
								? value.error.status
								: undefined;
					}
				} catch {}
			}
			return new CliReadError(
				`Tedix CLI read failed (${how})${diagnostic ? `: ${diagnostic}` : ""}`,
				code,
				status,
			);
		};
		const kill = (signal: NodeJS.Signals) => {
			try {
				if (process.platform !== "win32" && child.pid)
					process.kill(-child.pid, signal);
				else child.kill(signal);
			} catch {}
		};
		const fail = (error: Error) => {
			if (terminal) return;
			terminal = true;
			options.trace?.settled();
			clearTimeout(timer);
			child.stdout?.destroy();
			child.stdin?.destroy();
			kill("SIGTERM");
			// Keep the bounded escalation alive even if the immediate child
			// closes while an inherited group member remains.
			setTimeout(() => kill("SIGKILL"), 100);
			reject(error);
		};
		// Monotonic, so a wall-clock jump cannot stretch the ceiling.
		const hardDeadlineAt =
			performance.now() +
			Math.max(timeoutMs, options.maxTimeoutMs ?? timeoutMs);
		let armedAt = performance.now(),
			armedMs = timeoutMs,
			stallCredited = false;
		const arm = (ms: number) => {
			armedAt = performance.now();
			armedMs = ms;
			timer = setTimeout(expire, ms);
		};
		const expire = () => {
			// A timer that fires long after it was due means this process was
			// not running (machine load, sleep), and the child was starved with
			// it. On 14 Dec 2026 such reads had sent their request yet were
			// killed with no time left to answer. Give back the lost time once.
			const lateMs = performance.now() - armedAt - armedMs;
			if (!stallCredited && lateMs > STALL_CREDIT_MIN_MS) {
				stallCredited = true;
				options.trace?.mark("stallCreditedAt");
				arm(Math.min(lateMs, timeoutMs));
				return;
			}
			const grace = Math.min(
				options.deadlineGraceMs?.() ?? 0,
				hardDeadlineAt - performance.now(),
			);
			if (grace > 0 && Number.isFinite(grace)) {
				arm(grace);
				return;
			}
			fail(new Error("Tedix CLI read deadline elapsed"));
		};
		let timer = setTimeout(expire, timeoutMs);
		if (input !== undefined) {
			child.stdin?.on("error", () => {});
			child.stdin?.end(input);
		}
		child.stdout!.on("data", (chunk: Buffer) => {
			if (terminal) return;
			options.trace?.mark("stdoutObservedAt");
			const n = chunk.byteLength;
			if (!Number.isSafeInteger(n) || n > HOOK_READ_STDOUT_LIMIT - bytes) {
				fail(new Error("Tedix CLI read output exceeds byte limit"));
				return;
			}
			bytes += n;
			chunks.push(chunk);
		});
		child.stdout!.on("error", () =>
			fail(new Error("Tedix CLI read stream failed")),
		);
		child.stderr?.on("data", (chunk: Buffer) => {
			options.trace?.stderr(chunk);
			stderr = Buffer.concat([stderr, chunk]).subarray(-HOOK_READ_STDERR_TAIL);
		});
		child.stderr?.on("error", () => {});
		child.on("error", (error) => fail(failure(error.message)));
		child.on("close", (code, signal) => {
			options.trace?.mark("closeObservedAt");
			if (terminal) return;
			if (code !== 0 || signal !== null) {
				fail(failure(signal ? `signal ${signal}` : `exit ${code}`));
				return;
			}
			try {
				const text = new TextDecoder("utf-8", { fatal: true }).decode(
					Buffer.concat(chunks, bytes),
				);
				const value: unknown = JSON.parse(text);
				if (!isObject(value))
					throw new Error("Tedix CLI returned an unexpected shape");
				terminal = true;
				options.trace?.settled();
				clearTimeout(timer);
				resolve(value);
			} catch {
				fail(new Error("Tedix CLI returned invalid JSON"));
			}
		});
	});
}

function spawnJson(
	args: string[],
	timeoutMs: number,
	input?: string,
	options?: ReadOptions,
): Promise<JsonObject> {
	const [command, prefix] = selfCommand();
	return readJsonChild(
		command,
		[...prefix, ...args],
		timeoutMs,
		input,
		options,
	);
}

function plain(value: unknown): JsonObject {
	return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/**
 * Run one CLI read. Local context resolution runs in-process with the same
 * result as its `--json` command; every other read runs this CLI as a child so
 * it keeps its complete auth, profile and organization routing.
 */
export const cliRead: ReadJson = async (args, timeoutMs, input, options) => {
	const allowDefault = args[5] === "--allow-default";
	const tail = args.slice(allowDefault ? 6 : 5);
	if (
		args.slice(0, 5).join(" ") === "setup agents context show --json" &&
		(tail.length === 0 || (tail.length === 2 && tail[0] === "--session"))
	)
		return plain(
			resolveAgentContext({
				...(options?.cwd ? { cwd: options.cwd } : {}),
				...(allowDefault ? { allowDefault: true } : {}),
				...(tail[1] ? { sessionId: tail[1] } : {}),
			}),
		);
	return spawnJson(args, timeoutMs, input, options);
};

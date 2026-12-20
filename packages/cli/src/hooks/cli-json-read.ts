import { spawn } from "node:child_process";
import { resolveAgentContext } from "../agent-context";
import type { DispatchReadTrace } from "../dispatch-read-trace";
import { selfCommand } from "../shared";
import { isObject, type JsonObject } from "./hook-json";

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

export interface ReadOptions {
	trace?: DispatchReadTrace;
	/**
	 * The directory the read resolves its context from (the child's working
	 * directory). The caller's own working directory never changes: a
	 * `process.chdir` round trip made `getcwd` fail with EINTR under launchd.
	 */
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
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
	if (options.signal?.aborted) return Promise.reject(options.signal.reason);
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
			options.signal?.removeEventListener("abort", abort);
			child.stdout?.destroy();
			child.stdin?.destroy();
			kill("SIGTERM");
			// Keep the bounded escalation alive even if the immediate child
			// closes while an inherited group member remains.
			setTimeout(() => kill("SIGKILL"), 100);
			reject(error);
		};
		const abort = () => fail(new Error("Tedix CLI read cancelled"));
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
		options.signal?.addEventListener("abort", abort, { once: true });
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
				options.signal?.removeEventListener("abort", abort);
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

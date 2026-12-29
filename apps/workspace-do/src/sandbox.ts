/**
 * Runs model-authored code in a fresh Worker with no network: the only
 * things it can reach are the RPC stubs placed in its `env`. Each stub is a
 * loopback into this workspace object, where the wrapped binding runs.
 */
import { loadAppRuntimeWorker } from "@tedix/api-contract/utils/app-runtime-loader";
import { validateAppSource } from "@tedix/api-contract/utils/app-source-validation";
import {
	withDynamicWorkerLoaderDiagnostics,
	withModelAuthoredCodeIsolation,
} from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { callFailureText } from "./call-failure";
import type {
	SandboxRunInput,
	SandboxRunResult,
	ScriptReplay,
	WorkspaceSandbox,
} from "./runtime";

const COMPATIBILITY_DATE = "2026-05-14";
export const SANDBOX_TIMEOUT_MS = 60_000;
// CPU time, not waiting: a run spends little on calls it awaits, so this
// leaves room for real data work while a tight loop is cut off.
export const SANDBOX_CPU_MS = 10_000;
// Bound concurrent runs at the caller, before allocating a runner per run.
const MAX_ACTIVE_SANDBOXES = 8;
const SANDBOX_WAIT_MS = 2_000;
const CPU_LIMIT_ERROR_PATTERN = /CPU (?:time )?limit|exceeded[^.]*\bCPU\b/i;
const SANDBOX_BUSY =
	"Too many workspace code runs are active. Wait for one to finish, then try this call again.";

function sandboxTimeoutError(timeoutMs: number): string {
	return `The code did not finish within ${Math.round(timeoutMs / 1000)} s, so its result is unknown. Calls it made before then may have taken effect; later ones are refused. Read the current state before you repeat a change, and split long work into shorter runs.`;
}

export function sandboxCpuError(cpuMs: number): string {
	return `The code used more than ${Math.round(cpuMs / 1000)} s of processor time, so it was stopped and its result is unknown. Calls it made before then may have taken effect. Read the current state before you repeat a change, and do less work per run: fetch only the rows you need, avoid large loops, and split the work across runs.`;
}

/**
 * Entry module of the sandbox Worker. It imports the model's module,
 * captures console output, runs the default export with `env`, and returns
 * `{result, logs, error}` over RPC. Any throw becomes `error`.
 */
export const SANDBOX_HARNESS = `
import { WorkerEntrypoint } from "cloudflare:workers";
const MAX_LOGS = 200;
function show(value) {
	if (typeof value === "string") return value;
	try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
// What the model reads when its code throws: an Error's message, or the thrown value itself.
function failure(error) {
	if (error instanceof Error) return error.message || error.name;
	if (typeof error === "string" && error) return error;
	return "The code threw " + show(error).slice(0, 2000) + " instead of an Error";
}
// An RPC stub's own fetch is HTTP, so web.fetch travels as fetchPage.
const RPC_NAMES = Object.assign(Object.create(null), { fetch: "fetchPage" });
// A script that pauses for an approval runs again from its start, and calls it
// already made are answered from the workspace's record. It takes the same path
// only if the clock, chance and the order of replies are the same, so all three
// come from here.
const realTimeout = globalThis.setTimeout;
const drained = () => new Promise((resolve) => realTimeout(resolve, 0));
function replayable({ startedAt, seed }) {
	let now = startedAt;
	const RealDate = Date;
	const VirtualDate = new Proxy(RealDate, {
		construct: (target, args, type) => Reflect.construct(target, args.length ? args : [now], type),
		apply: () => new RealDate(now).toString(),
		get: (target, key) => key === "now" ? () => now : Reflect.get(target, key),
	});
	RealDate.prototype.constructor = VirtualDate;
	globalThis.Date = VirtualDate;
	// A timer moves the clock too, so a loop that waits for a time ends.
	globalThis.setTimeout = (run, ms, ...args) => {
		const due = now + Math.max(0, Number(ms) || 0);
		return realTimeout(() => { now = Math.max(now, due); run(...args); }, ms);
	};
	let [a, b, c, d] = seed;
	// sfc32
	const word = () => {
		const sum = (a + b + d) >>> 0;
		d = (d + 1) >>> 0;
		a = (b ^ (b >>> 9)) >>> 0;
		b = (c + (c << 3)) >>> 0;
		c = (((c << 21) | (c >>> 11)) + sum) >>> 0;
		return sum;
	};
	for (let i = 0; i < 12; i++) word();
	Math.random = () => word() / 2 ** 32;
	const fill = (array) => {
		const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
		for (let i = 0; i < bytes.length; i++) bytes[i] = word() >>> 24;
		return array;
	};
	Object.defineProperties(crypto, {
		getRandomValues: { value: fill },
		randomUUID: { value: () => {
			const bytes = fill(new Uint8Array(16));
			bytes[6] = (bytes[6] & 15) | 64;
			bytes[8] = (bytes[8] & 63) | 128;
			const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
			return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
		} },
	});
	return { advance: (time) => { if (time > now) now = time; } };
}
// Each env binding answers { ok, value | error }; the model's code gets a value or a throw.
// "held" means the call waits for a person: it stays open, and once nothing else can
// happen the script is paused.
function unwrap(env, clock, pause) {
	const out = {};
	const replies = [];
	let sequence = 0, inFlight = 0, held = 0, next = 1, handing = false, paused = false;
	async function handOut() {
		if (handing) return;
		handing = true;
		for (;;) {
			// Let the script act on one reply before it gets the next.
			await drained();
			replies.sort((x, y) => x.order - y.order);
			const reply = replies[0];
			// An earlier reply is still on its way.
			if (!reply || (reply.order > next && inFlight > 0)) break;
			replies.shift();
			next = Math.max(next, reply.order + 1);
			clock.advance(reply.at);
			reply.give();
		}
		handing = false;
		if (held && !replies.length && !inFlight) {
			paused = true;
			pause();
		}
	}
	for (const [name, stub] of Object.entries(env)) {
		out[name] = new Proxy({}, {
			get(_target, method) {
				if (typeof method !== "string") return undefined;
				return (...args) => new Promise((resolve, reject) => {
					if (paused) return;
					inFlight++;
					// Number the call before crossing RPC, including for concurrent calls.
					const call = { sequence: ++sequence, args };
					const answer = (outcome, error) => {
						inFlight--;
						if (outcome && outcome.held === true) held++;
						else replies.push({
							order: (outcome && outcome.order) || 0,
							at: (outcome && outcome.at) || 0,
							give: () => {
								if (outcome && outcome.ok === true) resolve(outcome.value);
								else reject(error || new Error((outcome && outcome.error) || (name + "." + method + " failed")));
							},
						});
						handOut();
					};
					(async () => stub[RPC_NAMES[method] ?? method](call))().then(
						(outcome) => answer(outcome),
						(error) => answer(undefined, error || new Error(name + "." + method + " failed")),
					);
				});
			},
		});
	}
	return out;
}
export default class extends WorkerEntrypoint {
	// Binding stubs arrive as the RPC argument: a loader manifest env cannot carry them.
	async run(env, timeoutMs, timeoutError, replay) {
		const logs = [];
		const capture = (...args) => { if (logs.length < MAX_LOGS) logs.push(args.map(show).join(" ")); };
		for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = capture;
		let timer, pause;
		try {
			// Return from the RPC on timeout so workerd can release the Worker
			// and its argument stubs. Include module evaluation in the deadline.
			return await Promise.race([
				new Promise(resolve => {
					timer = realTimeout(() => resolve({ ok: false, logs: [], error: timeoutError }), timeoutMs);
				}),
				new Promise(resolve => { pause = () => resolve({ ok: false, logs: [], paused: true }); }),
				(async () => {
					try {
						const clock = replayable(replay);
						const { default: main } = await import("./agent.js");
						if (typeof main !== "function") throw new Error("Module must export default async (env) => …");
						const result = await main(unwrap(env ?? {}, clock, pause));
						return { ok: true, result: result === undefined ? undefined : JSON.parse(JSON.stringify(result)), logs };
					} catch (error) {
						return { ok: false, logs, error: failure(error) };
					}
				})(),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
}
`;

export function newScriptReplay(): ScriptReplay {
	return {
		startedAt: Date.now(),
		seed: [...crypto.getRandomValues(new Uint32Array(4))],
	};
}

interface SandboxEntrypoint {
	run(
		env: Record<string, unknown>,
		timeoutMs: number,
		timeoutError: string,
		replay: ScriptReplay,
	): Promise<Omit<SandboxRunResult, "durationMs">>;
}

function disposable(handle: object): Disposable | undefined {
	if (Symbol.dispose in handle && typeof handle[Symbol.dispose] === "function")
		return handle as Disposable;
}

export async function runLoadedSandbox(
	loader: WorkerLoader,
	input: SandboxRunInput,
): Promise<Omit<SandboxRunResult, "durationMs">> {
	const isolated = withModelAuthoredCodeIsolation(loader, {
		surface: "workspace_object_code",
		reason: "workspace_turn_code",
	});
	const timeoutMs = input.timeoutMs ?? SANDBOX_TIMEOUT_MS;
	try {
		const worker = isolated.load({
			compatibilityDate: COMPATIBILITY_DATE,
			compatibilityFlags: ["disallow_importable_env"],
			mainModule: "harness.js",
			modules: { "harness.js": SANDBOX_HARNESS, "agent.js": input.code },
			env: {},
			globalOutbound: null,
			limits: { cpuMs: SANDBOX_CPU_MS },
		});
		using workerHandle = disposable(worker);
		const entrypoint = worker.getEntrypoint() as unknown as SandboxEntrypoint;
		using entrypointHandle = disposable(entrypoint);
		const pending = entrypoint.run(
			input.env,
			timeoutMs,
			sandboxTimeoutError(timeoutMs),
			input.replay ?? newScriptReplay(),
		);
		using pendingHandle = disposable(pending);
		const outcome = await pending;
		using outcomeHandle = disposable(outcome);
		return { ...outcome };
	} catch (error) {
		const message = callFailureText(error);
		if (/^Dynamic worker concurrency limit exceeded\b/i.test(message))
			return { ok: false, logs: [], error: SANDBOX_BUSY };
		return {
			ok: false,
			logs: [],
			error: CPU_LIMIT_ERROR_PATTERN.test(message)
				? sandboxCpuError(SANDBOX_CPU_MS)
				: message,
		};
	}
}

export function createLimitedSandbox(
	run: (
		input: SandboxRunInput,
	) => Promise<Omit<SandboxRunResult, "durationMs">>,
): WorkspaceSandbox {
	let active = 0;
	const waiters = new Set<() => void>();

	async function acquire() {
		if (active < MAX_ACTIVE_SANDBOXES) {
			active++;
			return true;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await new Promise<boolean>((resolve) => {
				const wake = () => resolve(true);
				waiters.add(wake);
				timer = setTimeout(() => {
					waiters.delete(wake);
					resolve(false);
				}, SANDBOX_WAIT_MS);
			});
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		async run(input: SandboxRunInput): Promise<SandboxRunResult> {
			const started = Date.now();
			const failed = (error: string): SandboxRunResult => ({
				ok: false,
				logs: [],
				error,
				durationMs: Date.now() - started,
			});
			if (!(await acquire())) return failed(SANDBOX_BUSY);
			// Whatever goes wrong with the model's code, loading it included, is
			// this run's result and never a throw: the turn goes on.
			try {
				const outcome = await run(input);
				using outcomeHandle = disposable(outcome);
				return { ...outcome, durationMs: Date.now() - started };
			} catch (error) {
				return failed(callFailureText(error));
			} finally {
				const next = waiters.values().next().value;
				if (next) {
					waiters.delete(next);
					next();
				} else {
					active--;
				}
			}
		},
	};
}

/** Use the same source checks and capability-free App dry-load as the API. */
export async function validateWorkspaceAppSource(
	loader: WorkerLoader,
	files: Record<string, string>,
	compatibilityDate?: unknown,
) {
	await validateAppSource(
		async (source, date) => {
			try {
				const codeHash = await sha256Hex(
					JSON.stringify([date, Object.entries(source).sort()]),
				);
				const worker = loadAppRuntimeWorker(
					withDynamicWorkerLoaderDiagnostics(loader, {
						surface: "workspace_app_validation",
						reason: "workspace_app_validation",
					}),
					`validate:${codeHash}`,
					source,
					{ compatibilityDate: date, validation: true },
				);
				return await worker
					.getEntrypoint()
					.fetch(new Request("https://validate/"));
			} catch (error) {
				return new Response(
					`server.js:1:1: App dry-load failed: ${error instanceof Error ? error.message : String(error)}`,
					{ status: 400 },
				);
			}
		},
		files,
		compatibilityDate,
	);
}

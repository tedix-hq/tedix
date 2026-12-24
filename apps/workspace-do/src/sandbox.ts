/**
 * Runs model-authored code in a fresh Worker with no network: the only
 * things it can reach are the RPC stubs placed in its `env`. Each stub is a
 * loopback into this workspace object, where the wrapped binding runs.
 */
import { loadAppRuntimeWorker } from "@tedix/api-contract/utils/app-runtime";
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

export function sandboxTimeoutError(timeoutMs: number): string {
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
// Each env binding answers { ok, value | error }; the model's code gets a value or a throw.
function unwrap(env, indexedCalls) {
	const out = {};
	let sequence = 0;
	for (const [name, stub] of Object.entries(env)) {
		out[name] = new Proxy({}, {
			get(_target, method) {
				if (typeof method !== "string") return undefined;
				return async (...args) => {
					// Allocate before crossing RPC, including for concurrent calls.
					const params = indexedCalls ? [{ sequence: ++sequence, args }] : args;
					const outcome = await stub[RPC_NAMES[method] ?? method](...params);
					if (outcome && outcome.ok === true) return outcome.value;
					throw new Error((outcome && outcome.error) || (name + "." + method + " failed"));
				};
			},
		});
	}
	return out;
}
export default class extends WorkerEntrypoint {
	// Binding stubs arrive as the RPC argument: a loader manifest env cannot carry them.
	async run(env, timeoutMs, timeoutError, indexedCalls) {
		const logs = [];
		const capture = (...args) => { if (logs.length < MAX_LOGS) logs.push(args.map(show).join(" ")); };
		for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = capture;
		let timer;
		try {
			// Return from the RPC on timeout so workerd can release the Worker
			// and its argument stubs. Include module evaluation in the deadline.
			return await Promise.race([
				new Promise(resolve => {
					timer = setTimeout(() => resolve({ ok: false, logs: [], error: timeoutError }), timeoutMs);
				}),
				(async () => {
					try {
						const { default: main } = await import("./agent.js");
						if (typeof main !== "function") throw new Error("Module must export default async (env) => …");
						const result = await main(unwrap(env ?? {}, indexedCalls));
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

interface SandboxEntrypoint {
	run(
		env: Record<string, unknown>,
		timeoutMs: number,
		timeoutError: string,
		indexedCalls: boolean,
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
			input.indexedCalls === true,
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

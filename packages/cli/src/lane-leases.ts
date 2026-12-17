import { spawn, type ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";
import type { WorkAttemptSchema } from "@tedix/api-contract/schemas/work-attempts";
import type { infer as Infer } from "zod";
import type {
	createLaneHeartbeat,
	createLaneInspectionReporter,
	createLaneStepSender,
} from "./lane-heartbeat";
import { CliReadError } from "./hooks/hook-io";
import { RUN_CALL_TIMEOUT_MS, RunStepsUnavailableError } from "./lane-steps";
import { inDarkWake } from "./stored-session-renewal";
import { LEASE_WORKER_ENV, selfCommand } from "./shared";
import {
	createLeaseRenewer,
	isAttemptRefusal,
	isMissingAgentSession,
	type LeaseRenewer,
} from "./lease-renewer";

type LeaseReceipt = Parameters<ReturnType<typeof createLaneHeartbeat>>[0];
type LeaseState = {
	receipt: LeaseReceipt;
	heartbeatPath?: string;
	expiry?: number;
	spawned?: boolean;
};
type LeaseEvent =
	| { kind: "renewed"; expiry: number }
	| { kind: "lost"; missingSession?: boolean }
	| { kind: "log"; event: string; detail: string }
	| { kind: "confirmed"; expiry: number };
type Notify = (event: LeaseEvent) => void;
type LeaseUpdate = Pick<LeaseState, "spawned"> &
	Pick<LeaseReceipt, "runnerSample">;

function applyLeaseUpdate(state: LeaseState, update: LeaseUpdate) {
	if (update.spawned !== undefined) state.spawned = update.spawned;
	if (update.runnerSample) state.receipt.runnerSample = update.runnerSample;
}
type LeaseWatch = (
	state: LeaseState,
	notify: Notify,
) => {
	update: (state: LeaseUpdate) => void;
	stop: (rejected?: boolean) => void;
};

const HEARTBEAT_CALL_BUDGET_MS = 15_000;
const INITIAL_HEARTBEAT_RETRY_MS = 2_000;
const MAX_HEARTBEAT_RETRY_MS = 15_000;

export function createLeaseWatch(
	renew: ReturnType<typeof createLaneHeartbeat>,
	latestAttempt: (
		id: string,
	) => Promise<
		| Pick<
				Infer<typeof WorkAttemptSchema>,
				"id" | "externalSessionKey" | "runtimeState" | "expiresAt"
		  >
		| undefined
	>,
	checkWake: () => boolean | Promise<boolean> = inDarkWake,
	timing?: { now?: () => number; wait?: (ms: number) => Promise<void> },
): LeaseWatch {
	// Every watch on this worker sees the same machine state. Share only
	// the pending probe so a burst of renewals starts one check.
	let waking: Promise<boolean> | undefined;
	const darkWake = () =>
		(waking ??= Promise.resolve(checkWake()).finally(() => {
			waking = undefined;
		}));
	const pendingHeartbeatWrites = new Set<string>();
	return (leaseState, notify) => {
		const { receipt } = leaseState;
		const now = timing?.now ?? Date.now;
		let { expiry, spawned } = leaseState;
		let lastLeaseCheck = now();
		let nextLeaseProbe = 0;
		let checking = false;
		let stopped = false;
		let retryDelayMs = INITIAL_HEARTBEAT_RETRY_MS;
		const emit: Notify = (event) => {
			if (stopped) return;
			// The runner can be too busy to read IPC. Publish successful renewals
			// here so the supervisor sees them even while the runner is blocked.
			const path = leaseState.heartbeatPath;
			if (
				path &&
				(event.kind === "renewed" || event.kind === "confirmed") &&
				!pendingHeartbeatWrites.has(path)
			) {
				// The supervisor only uses mtime. One pending write covers a burst
				// without making any watch wait for the filesystem.
				pendingHeartbeatWrites.add(path);
				void writeFile(path, String(now()), { mode: 0o600 })
					.catch(() => {})
					.finally(() => pendingHeartbeatWrites.delete(path));
			}
			notify(event);
		};
		const log = (event: string, detail: string) =>
			emit({ kind: "log", event, detail });
		const leaseLost = (reason?: string) => {
			emit({ kind: "lost", missingSession: isMissingAgentSession(reason) });
			stop();
		};
		const stop = () => {
			stopped = true;
			renewer.stop();
			if (check) clearInterval(check);
		};
		const confirmAttempt = async () => {
			const latest = await latestAttempt(receipt.itemId);
			const confirmed = Date.parse(latest?.expiresAt ?? "");
			if (
				latest &&
				latest.id === receipt.attemptId &&
				latest.externalSessionKey === receipt.session &&
				["queued", "running", "waiting", "retrying"].includes(
					latest.runtimeState,
				) &&
				confirmed > now()
			)
				return confirmed;
		};
		const checkLease = async () => {
			const at = now();
			if (at - lastLeaseCheck > 5_000)
				log(
					"lease-check-delayed",
					`Lease check delayed by ${at - lastLeaseCheck} ms`,
				);
			lastLeaseCheck = at;
			if (
				stopped ||
				!spawned ||
				checking ||
				expiry === undefined ||
				at < Math.max(expiry, nextLeaseProbe)
			)
				return;
			checking = true;
			try {
				if (await darkWake()) return;
				// A renewal may have reached the server even if its reply was lost.
				const confirmed = await confirmAttempt();
				if (expiry > now()) return;
				if (confirmed !== undefined) {
					expiry = confirmed;
					renewer.confirm(confirmed);
					emit({ kind: "confirmed", expiry });
				} else leaseLost();
			} catch (error) {
				if (await darkWake()) return;
				log("lease-check-failed", String(error));
				// An unavailable authority cannot confirm that this Attempt ended.
				nextLeaseProbe = now() + 10_000;
			} finally {
				checking = false;
			}
		};
		const check =
			expiry === undefined ? undefined : setInterval(checkLease, 1000);
		const renewer: LeaseRenewer = createLeaseRenewer({
			expiresAt: expiry,
			// Without a confirmed lease, keep the old minute cadence until the
			// first renewal answers; an expired one is probed the same way.
			firstDelayMs: expiry === undefined ? 60_000 : 0,
			now,
			wait: timing?.wait,
			onRenewed: (expiresAt) => {
				retryDelayMs = INITIAL_HEARTBEAT_RETRY_MS;
				expiry = expiresAt;
				emit({ kind: "renewed", expiry });
			},
			onLost: leaseLost,
			// An expired lease is not proof the Attempt ended: a dark wake
			// defers the check, and otherwise the renewal call lets the
			// server arbitrate before the watcher reports a loss.
			onExpired: async () => ((await darkWake()) ? 60_000 : "step"),
			step: async () => {
				if (await darkWake()) return { kind: "retry", delayMs: 60_000 };
				if (stopped) return { kind: "stop" };
				const startedAt = now();
				const remaining = (expiry ?? startedAt) - startedAt;
				// Leave room for another request inside the last confirmed lease.
				const timeoutMs =
					remaining > 0
						? Math.min(HEARTBEAT_CALL_BUDGET_MS, remaining / 2)
						: HEARTBEAT_CALL_BUDGET_MS;
				try {
					const renewed = await renew(receipt, timeoutMs);
					const renewedExpiry = Date.parse(renewed.expiresAt);
					// A reply without an expiry still proves the lease is held;
					// keep the last confirmed horizon rather than reporting loss.
					return {
						kind: "renewed",
						elapsedMs: now() - startedAt,
						expiresAt: Number.isFinite(renewedExpiry)
							? renewedExpiry
							: expiry !== undefined && expiry > now()
								? expiry
								: now() + 60_000,
					};
				} catch (error) {
					// A refused fence is final even after a timeout, during wake or
					// while a run is preparing or collecting proof without a child.
					const refused = isAttemptRefusal(error, "heartbeat");
					if (!refused && (await darkWake()))
						return { kind: "retry", delayMs: 60_000 };
					log("heartbeat-failed", String(error));
					if (refused) return { kind: "lost", reason: String(error) };
					const retryAt = now();
					const timeLeft = (expiry ?? retryAt) - retryAt;
					const delayMs =
						timeLeft > 0
							? Math.max(500, Math.min(retryDelayMs, timeLeft / 3))
							: retryDelayMs;
					retryDelayMs = Math.min(MAX_HEARTBEAT_RETRY_MS, retryDelayMs * 2);
					return {
						kind: "retry",
						delayMs,
					};
				}
			},
		});
		return {
			update: (state) => {
				applyLeaseUpdate(leaseState, state);
				spawned = leaseState.spawned;
			},
			stop,
		};
	};
}

type SendSteps = ReturnType<typeof createLaneStepSender>;
type ReportInspection = ReturnType<typeof createLaneInspectionReporter>;
type RunIdentity = Pick<
	LeaseReceipt,
	"itemId" | "attemptId" | "session" | "executorKey"
>;
type RunCall =
	| {
			kind: "steps";
			receipt: RunIdentity;
			steps: Parameters<SendSteps>[1];
			appliedMessageIds: string[];
	  }
	| {
			kind: "inspection";
			receipt: RunIdentity;
			input: Parameters<ReportInspection>[1];
	  };
type CallError = {
	message: string;
	code?: string;
	status?: number;
	unavailable?: boolean;
};

type WatchCommand =
	| { id: number; watch: LeaseState }
	| { id: number; update: LeaseUpdate }
	| { id: number; stop: true; rejected?: boolean }
	| { call: number; run: RunCall };

type WorkerMessage =
	| { ready: true }
	| { id: number; event: LeaseEvent }
	| { call: number; value?: unknown; error?: CallError };

/** How often the dispatcher counts down its pending run calls. */
const RUN_CALL_TICK_MS = 1_000;
/** How long the worker keeps an idle run's gateway connection. */
const RUN_CONNECTION_IDLE_MS = 10 * 60_000;

/**
 * Run step sends and inspection reports in this worker instead of the
 * dispatcher's own process: a dispatcher busy with many runs read the
 * gateway's answers too late, and the call deadline elapsed after the
 * server had already answered.
 */
export function serveRunCalls(
	calls: {
		sendSteps: SendSteps;
		reportInspection: ReportInspection;
	},
	clock: () => number = () => performance.now(),
) {
	// Connections are cached per receipt object; keep one per admitted run.
	const receipts = new Map<string, { receipt: LeaseReceipt; at: number }>();
	// A refused run stays refused after its idle connection is dropped.
	const rejected = new Set<string>();
	// A run's step sends go one at a time: a send the dispatcher gave up on
	// still finishes before its replay, which the server then deduplicates.
	const stepSends = new Map<string, Promise<unknown>>();
	const keyFor = (identity: RunIdentity) =>
		JSON.stringify([
			identity.itemId,
			identity.attemptId,
			identity.session,
			identity.executorKey,
		]);
	const receiptFor = (key: string, identity: RunIdentity) => {
		// Refresh in insertion order, so only the expired prefix needs a scan.
		const now = clock();
		for (const [oldest, entry] of receipts) {
			if (now - entry.at <= RUN_CONNECTION_IDLE_MS) break;
			receipts.delete(oldest);
		}
		const receipt: LeaseReceipt = receipts.get(key)?.receipt ?? { ...identity };
		if (rejected.has(key)) receipt.leaseRejected = true;
		receipts.delete(key);
		receipts.set(key, { receipt, at: now });
		return receipt;
	};
	const reject = (identity: RunIdentity) => {
		const key = keyFor(identity);
		rejected.add(key);
		const cached = receipts.get(key);
		if (cached) cached.receipt.leaseRejected = true;
	};
	const refused = () =>
		new CliReadError("Attempt lease expired", "INVALID_LEASE");
	const runCall = async (run: RunCall): Promise<unknown> => {
		const key = keyFor(run.receipt);
		if (run.kind === "inspection") {
			if (rejected.has(key)) throw refused();
			return calls.reportInspection(receiptFor(key, run.receipt), run.input);
		}
		const send = (stepSends.get(key) ?? Promise.resolve())
			.catch(() => {})
			.then(async () => {
				if (rejected.has(key)) throw refused();
				const receipt = receiptFor(key, run.receipt);
				try {
					return await calls.sendSteps(
						receipt,
						run.steps,
						run.appliedMessageIds,
					);
				} catch (error) {
					if (isAttemptRefusal(error, "step") && !isMissingAgentSession(error))
						reject(run.receipt);
					throw error;
				}
			});
		stepSends.set(key, send);
		try {
			return await send;
		} finally {
			if (stepSends.get(key) === send) stepSends.delete(key);
		}
	};
	return { runCall, reject };
}

function callError(error: unknown): CallError {
	if (!(error instanceof Error)) return { message: String(error) };
	return {
		message: error.message,
		...("code" in error && typeof error.code === "string"
			? { code: error.code }
			: {}),
		...("status" in error && typeof error.status === "number"
			? { status: error.status }
			: {}),
		...(error instanceof RunStepsUnavailableError ? { unavailable: true } : {}),
	};
}

function callFailure(error: CallError): Error {
	if (error.unavailable) return new RunStepsUnavailableError(error.message);
	return new CliReadError(error.message, error.code, error.status);
}

export function serveLeaseWatches(
	watch: LeaseWatch,
	calls?: { sendSteps: SendSteps; reportInspection: ReportInspection },
) {
	const watches = new Map<
		number,
		{ receipt: LeaseReceipt; watch: ReturnType<LeaseWatch> }
	>();
	const runs = calls ? serveRunCalls(calls) : undefined;
	const lost = (id: number, missingSession = false) => {
		const entry = watches.get(id);
		if (!entry) return;
		watches.delete(id);
		entry.receipt.leaseRejected = true;
		entry.watch.stop();
		// A restored session can use the same Attempt again. Only a rejected
		// fence permanently blocks queued step writes for that identity.
		if (!missingSession) runs?.reject(entry.receipt);
		if (process.connected)
			process.send?.({ id, event: { kind: "lost", missingSession } });
	};
	process.on("message", (message: WatchCommand) => {
		if ("call" in message) {
			const reply = (result: { value?: unknown; error?: CallError }) => {
				if (process.connected)
					process.send?.({ call: message.call, ...result });
			};
			if (!runs)
				reply({ error: { message: "This lane worker runs no run calls" } });
			else
				runs.runCall(message.run).then(
					(value) => reply({ value }),
					(error) => {
						reply({ error: callError(error) });
						if (message.run.kind === "steps" && isAttemptRefusal(error, "step"))
							for (const [id, entry] of watches)
								if (entry.receipt.attemptId === message.run.receipt.attemptId)
									lost(id, isMissingAgentSession(error));
					},
				);
			return;
		}
		const { id } = message;
		if ("watch" in message) {
			watches.set(id, {
				receipt: message.watch.receipt,
				watch: watch(message.watch, (event) => {
					if (event.kind === "lost") lost(id, event.missingSession);
					else if (process.connected) process.send?.({ id, event });
				}),
			});
		} else if ("update" in message) {
			watches.get(id)?.watch.update(message.update);
		} else if (message.rejected) {
			lost(id);
		} else {
			watches.get(id)?.watch.stop();
			watches.delete(id);
		}
	});
	process.on("disconnect", () => process.exit(0));
	process.send?.({ ready: true } satisfies WorkerMessage);
}

/**
 * The dispatcher's lease worker: one child process that renews leases and
 * carries each run's step sends and inspection reports, away from the
 * dispatcher's busy event loop.
 */
export function childLaneWorker(
	scope: string[],
	env: NodeJS.ProcessEnv,
	program = selfCommand,
	timing: { callTimeoutMs?: number; tickMs?: number } = {},
): {
	watch: LeaseWatch;
	sendSteps: SendSteps;
	reportInspection: ReportInspection;
} {
	const callTimeoutMs = timing.callTimeoutMs ?? RUN_CALL_TIMEOUT_MS;
	const tickMs = timing.tickMs ?? RUN_CALL_TICK_MS;
	const watches = new Map<number, { state: LeaseState; notify: Notify }>();
	const calls = new Map<
		number,
		{
			run: RunCall;
			waitedMs: number;
			replayed: boolean;
			repliesAtStart: number;
			resolve: (value: unknown) => void;
			reject: (error: Error) => void;
		}
	>();
	let nextId = 0;
	let nextCall = 0;
	let replies = 0;
	let child: ChildProcess | undefined;
	let ready = false;
	let countdown: ReturnType<typeof setInterval> | undefined;
	let lastTick = 0;
	// A call's budget counts only time this process could read the worker's
	// answer. A dispatcher event loop blocked for a minute fires its timers
	// before it reads the answers that arrived meanwhile, so wall time alone
	// failed calls the worker had already answered.
	const tick = () => {
		const at = Date.now();
		const elapsed = Math.min(at - lastTick, tickMs * 2);
		lastTick = at;
		const worker = child;
		const through = nextCall;
		// Read replies already in the pipe before judging any call.
		setImmediate(() => {
			if (!worker || child !== worker) return;
			for (const [id, pending] of calls) {
				if (id > through) break;
				pending.waitedMs += elapsed;
				if (pending.waitedMs < callTimeoutMs) continue;
				const error = new Error(
					"Lease worker did not answer the run call in time",
				);
				// One slow request must not interrupt other runs' renewals.
				if (pending.repliesAtStart === replies) {
					restart(worker, error);
					worker.kill();
					return;
				}
				calls.delete(id);
				pending.reject(error);
			}
			settleCountdown();
			release();
		});
	};
	const settleCountdown = () => {
		if (calls.size && !countdown) {
			lastTick = Date.now();
			countdown = setInterval(tick, tickMs);
		} else if (!calls.size && countdown) {
			clearInterval(countdown);
			countdown = undefined;
		}
	};
	const send = (command: WatchCommand) => {
		if (ready && child?.connected) child.send(command, () => {});
	};
	const release = () => {
		if (!watches.size && !calls.size && child?.connected) {
			const worker = child;
			child = undefined;
			worker.disconnect();
		}
	};
	const rejectCalls = (attemptId: string | undefined) => {
		// A worker restart must not replay pending batches for a lost lease.
		for (const [call, pending] of calls) {
			if (pending.run.receipt.attemptId !== attemptId) continue;
			calls.delete(call);
			pending.reject(
				new CliReadError("Attempt lease expired", "INVALID_LEASE"),
			);
		}
		settleCountdown();
	};
	const restart = (worker: ChildProcess, error: Error) => {
		if (child !== worker) return;
		child = undefined;
		// Replay a step batch once under the original fence and sequence
		// numbers. An inspection answer has no such replay guarantee.
		for (const [id, pending] of calls) {
			if (pending.run.kind === "steps" && !pending.replayed) {
				pending.replayed = true;
				pending.waitedMs = 0;
				pending.repliesAtStart = replies;
				continue;
			}
			calls.delete(id);
			pending.reject(error);
		}
		settleCountdown();
		if (watches.size || calls.size) {
			console.error("Restarting lease worker:", error.message);
			setTimeout(() => {
				if (!child && (watches.size || calls.size)) start();
			}, tickMs).unref();
		}
	};
	const start = () => {
		const [command, prefix] = program();
		const worker = spawn(command, [...prefix, ...scope], {
			env: { ...env, [LEASE_WORKER_ENV]: "1" },
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		});
		child = worker;
		ready = false;
		worker.on("message", (message: WorkerMessage) => {
			if (child !== worker) return;
			if ("ready" in message) {
				ready = true;
				for (const [id, { state }] of watches) send({ id, watch: state });
				for (const [call, { run }] of calls) send({ call, run });
				return;
			}
			if ("call" in message) {
				replies++;
				const pending = calls.get(message.call);
				if (!pending) return;
				calls.delete(message.call);
				if (message.error) pending.reject(callFailure(message.error));
				else pending.resolve(message.value);
				settleCountdown();
				release();
				return;
			}
			const { id, event } = message;
			if (event.kind !== "log") replies++;
			const entry = watches.get(id);
			if (!entry) return;
			if (
				(event.kind === "renewed" || event.kind === "confirmed") &&
				entry.state.expiry !== undefined &&
				Number.isFinite(event.expiry)
			)
				entry.state.expiry = event.expiry;
			if (event.kind === "lost") {
				watches.delete(id);
				rejectCalls(entry.state.receipt.attemptId);
				release();
			}
			entry.notify(event);
		});
		worker.on("error", (error) =>
			console.error("Lease worker:", error.message),
		);
		const exited = () =>
			restart(worker, new Error("Lease worker exited during a run call"));
		worker.once("disconnect", exited);
		worker.once("close", exited);
		worker.unref();
	};
	const call = (run: RunCall) =>
		new Promise<unknown>((resolve, reject) => {
			const id = ++nextCall;
			calls.set(id, {
				run,
				waitedMs: 0,
				replayed: false,
				repliesAtStart: replies,
				resolve,
				reject,
			});
			settleCountdown();
			if (child) send({ call: id, run });
			else start();
		});
	const identity = (receipt: LeaseReceipt): RunIdentity => ({
		itemId: receipt.itemId,
		attemptId: receipt.attemptId,
		session: receipt.session,
		executorKey: receipt.executorKey,
	});
	return {
		watch: (state, notify) => {
			const id = ++nextId;
			watches.set(id, { state, notify });
			if (child) send({ id, watch: state });
			else start();
			return {
				update: (update) => {
					applyLeaseUpdate(state, update);
					send({ id, update });
				},
				stop: (rejected) => {
					if (!watches.delete(id)) return;
					if (rejected) rejectCalls(state.receipt.attemptId);
					send({ id, stop: true, rejected });
					release();
				},
			};
		},
		sendSteps: (receipt, steps, appliedMessageIds) =>
			call({
				kind: "steps",
				receipt: identity(receipt),
				steps,
				appliedMessageIds,
			}),
		reportInspection: async (receipt, input) => {
			await call({ kind: "inspection", receipt: identity(receipt), input });
		},
	};
}

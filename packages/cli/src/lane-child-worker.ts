import { spawn, type ChildProcess } from "node:child_process";
import { CliReadError } from "./hooks/cli-json-read";
import { RUNNER_CREDENTIAL_EXCHANGE_MS } from "./external-agent-session-exchange";
import {
	callFailure,
	type RunCall,
	type RunCallHandlers,
	type RunIdentity,
	type WatchCommand,
	type WorkerMessage,
} from "./lane-lease-protocol";
import {
	applyLeaseUpdate,
	type LeaseReceipt,
	type LeaseState,
	type LeaseWatch,
	type Notify,
} from "./lane-leases";
import { RUN_CALL_TIMEOUT_MS } from "./lane-steps";
import { LEASE_WORKER_ENV, selfCommand } from "./shared";

/** How often the dispatcher counts down its pending run calls. */
const RUN_CALL_TICK_MS = 1_000;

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
): { watch: LeaseWatch } & RunCallHandlers {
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
				const budget =
					pending.run.kind === "credential"
						? RUNNER_CREDENTIAL_EXCHANGE_MS + tickMs * 2
						: callTimeoutMs;
				if (pending.waitedMs < budget) continue;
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
			// A forced runner restart kills its process group. Keep the watches
			// in their own group so they can cover the replacement's startup.
			detached: true,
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
		writeLaneCredential: ({
			itemId,
			attemptId,
			sessionKey,
			principalKey,
			workspace,
			organization,
			storeDir,
		}) =>
			call({
				kind: "credential",
				receipt: {
					itemId,
					attemptId,
					session: sessionKey,
					executorKey: principalKey,
				},
				workspace,
				organization,
				storeDir,
			}) as ReturnType<RunCallHandlers["writeLaneCredential"]>,
	};
}

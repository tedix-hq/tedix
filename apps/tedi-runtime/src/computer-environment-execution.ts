import { shellQuote } from "./computer-code-search";
import {
	computerEffectKey,
	record,
	roundTrip,
	runningExecutionReceipt,
	type ComputerEffect,
	type ExecRoundTrip,
} from "./computer-environment-receipts";
import type {
	ComputerEnvironment,
	ComputerEnvironmentActions,
	ComputerEnvironmentStore,
} from "./computer-environment-types";

export interface ComputerExecInput {
	command: string;
	env?: Record<string, string>;
	cwd?: string;
	timeoutMs?: number;
}

/**
 * The runtime retains ownership before dispatch, schedules a notification only
 * after detachment, and acknowledges terminal collection.
 *
 * The controller deliberately knows nothing about turns, schedules or
 * workflows: the Durable Object owns retention and the durable watcher
 * that turns a completion into a wake
 * (`computer-execution-wake.ts`). `collected` fires whenever the model already
 * holds the terminal receipt, so the watcher never delivers a notification for
 * something the model has just read.
 */
export interface DetachedExecutionWatch {
	/** Persist cleanup protection before native dispatch; do not notify yet. */
	retained?(execution: {
		executionId: string;
		command: string;
		environment: ComputerEnvironment;
	}): Promise<unknown>;
	detached(execution: {
		executionId: string;
		command: string;
		environment: ComputerEnvironment;
	}): Promise<unknown>;
	collected(executionId: string): Promise<unknown>;
}

const executions = new WeakMap<
	ComputerEnvironmentStore,
	Map<string, Promise<unknown>>
>();

/** Owns command dispatch and collection within one Computer environment scope. */
export class ComputerEnvironmentExecution {
	constructor(
		private readonly store: ComputerEnvironmentStore,
		private readonly key: string,
		private readonly actions: Pick<
			ComputerEnvironmentActions,
			"start" | "wait" | "read" | "cancel"
		>,
		private readonly wait: (ms: number) => Promise<void>,
		private readonly ready: () => Promise<{
			environment?: ComputerEnvironment;
			result?: unknown;
		}>,
		private readonly observeLiveReceipt: (
			environment: ComputerEnvironment,
			receipt: Record<string, unknown>,
		) => Promise<void>,
		private readonly watch?: DetachedExecutionWatch,
	) {}
	async exec(
		input: ComputerExecInput,
		toolCallId = crypto.randomUUID(),
	): Promise<unknown> {
		let pending = executions.get(this.store);
		if (!pending) {
			pending = new Map();
			executions.set(this.store, pending);
		}
		const key = computerEffectKey(toolCallId);
		const existing = pending.get(key);
		if (existing) {
			await existing;
			return this.executeOnce(input, key);
		}
		const execution = this.executeOnce(input, key);
		pending.set(key, execution);
		try {
			return await execution;
		} finally {
			pending.delete(key);
		}
	}
	private async executeOnce(
		input: ComputerExecInput,
		effectKey: string,
	): Promise<unknown> {
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(
				JSON.stringify({
					command: input.command,
					cwd: input.cwd,
					timeoutMs: input.timeoutMs,
					env: input.env
						? Object.fromEntries(
								Object.entries(input.env).sort(([a], [b]) =>
									a.localeCompare(b),
								),
							)
						: undefined,
				}),
			),
		);
		const inputHash = Array.from(new Uint8Array(digest), (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
		const effect = await this.store.get<ComputerEffect>(effectKey);
		if (effect) {
			if (effect.scopeKey !== this.key || effect.inputHash !== inputHash)
				throw new Error(
					"Computer tool-call identity cannot be reused for another scope or command",
				);
			return this.execution(effect.executionId, false);
		}
		const ready = await this.ready();
		if (!ready.environment) return ready.result;
		const environment = ready.environment;
		const id = crypto.randomUUID();
		// Persist ownership before dispatch. A transport failure must never cause command replay.
		await this.store.put(`${this.key}:execution:${id}`, environment);
		await this.store.put<ComputerEffect>(effectKey, {
			scopeKey: this.key,
			executionId: id,
			environment,
			inputHash,
		});
		const dispatchedAt = Date.now();
		try {
			// Cleanup must see this identity even if dispatch or its inline wait is
			// interrupted. Notification scheduling still belongs to detach below.
			await this.watch?.retained?.({
				command: input.command,
				environment,
				executionId: id,
			});
			const started = record(
				await this.actions.start(environment, {
					...input,
					command:
						input.env && Object.keys(input.env).length
							? `env ${Object.entries(input.env)
									.map(([key, value]) => shellQuote(`${key}=${value}`))
									.join(" ")} sh -c ${shellQuote(input.command)}`
							: input.command,
					cwd: input.cwd ?? environment.cwd,
					processId: id,
				}),
			);
			const dispatchedUntil = Date.now();
			const dispatchMs = dispatchedUntil - dispatchedAt;
			await this.observeLiveReceipt(environment, started);
			// A dispatch that never reached the workstation carries no phases, so
			// the transport share of THAT trip is the whole of it.
			const workstation = started.timings;
			// The start request stopped waiting at the transport deadline. The
			// command was dispatched under this id and the workstation never kills
			// on that deadline, so detach: hand back the polling handle.
			if (started.ok === false && started.requestTimedOut === true)
				return await this.detached(id, input.command, environment, {
					roundTrip: roundTrip({
						dispatchMs,
						readMs: 0,
						waitMs: 0,
						workstation,
					}),
				});
			if (started.ok === false) {
				// HTTP 400 and workstation setup errors reject before process launch.
				// Neither may leave a nonexistent execution in a later segment.
				if (started.status === 400 || started.setupError)
					await this.watch?.collected(id);
				return { ...started, executionId: id };
			}
			// Container-side waiting avoids Durable Object polling. The wait transport
			// adds 5s to this budget; neither deadline kills the process.
			const result = record(await this.actions.wait(environment, id, 90_000));
			await this.observeLiveReceipt(environment, result);
			const waitedUntil = Date.now();
			const waitMs = waitedUntil - dispatchedUntil;
			if (result.requestTimedOut === true || result.terminal !== true)
				return await this.detached(id, input.command, environment, {
					startedAt: result.startedAt,
					...(result.observation === "unavailable"
						? { observation: "unavailable" as const }
						: {}),
					roundTrip: roundTrip({
						// A wait that hit the transport deadline never reached a
						// container, so its `waitedMs` is this Worker's own budget
						// echoed back, not a measurement.
						containerWaitedMs:
							result.requestTimedOut === true ? undefined : result.waitedMs,
						dispatchMs,
						readMs: 0,
						waitMs,
						workstation,
					}),
				});
			// The model holds the terminal receipt, so no wake is owed for it.
			await this.watch?.collected(id);
			return this.result(id, result, {
				segments: {
					containerWaitedMs: result.waitedMs,
					dispatchMs,
					startedAt: waitedUntil,
					waitMs,
					workstation,
				},
			});
		} catch (error) {
			return {
				ok: false,
				executionId: id,
				outcome: "unknown",
				error: String(error),
				instruction:
					"Read this execution ID before deciding what to do. Do not repeat the command.",
			};
		}
	}
	/**
	 * Hand back a running receipt AND arm the completion wake.
	 *
	 * Arming before returning is what lets the receipt promise a notification:
	 * an arm that throws would otherwise leave the model told to wait for a wake
	 * that nothing will send, so the failure is loud here rather than silent
	 * hours later.
	 */
	private async detached(
		executionId: string,
		command: string,
		environment: ComputerEnvironment,
		detail: {
			startedAt?: unknown;
			observation?: "unavailable";
			roundTrip: ExecRoundTrip;
		},
	): Promise<Record<string, unknown>> {
		await this.watch?.detached({ command, environment, executionId });
		return runningExecutionReceipt(executionId, detail);
	}

	/**
	 * Turn a workstation result into the receipt the model reads, and stamp what
	 * the trip cost onto EVERY shape it can produce.
	 *
	 * `segments.startedAt` is when receipt assembly began, so `readMs` is
	 * measured here rather than guessed by the caller.
	 */
	private result(
		executionId: string,
		result: Record<string, unknown>,
		options: {
			cancel?: boolean;
			segments: {
				dispatchMs: number;
				waitMs: number;
				startedAt: number;
				containerWaitedMs?: unknown;
				workstation?: unknown;
			};
		},
	): unknown {
		const trip = roundTrip({
			containerWaitedMs: options.segments.containerWaitedMs,
			dispatchMs: options.segments.dispatchMs,
			readMs: Date.now() - options.segments.startedAt,
			waitMs: options.segments.waitMs,
			workstation: options.segments.workstation,
		});
		if (result.found === false)
			return {
				ok: false,
				executionId,
				outcome: "unknown",
				roundTrip: trip,
				instruction: "Read this execution ID; do not repeat the command.",
			};
		// A status read that hit the transport deadline says nothing about the
		// command, which is still running on the computer. A cancel that timed
		// out is different: the cancel is unconfirmed, so keep the failure.
		if (
			!options.cancel &&
			result.ok === false &&
			result.requestTimedOut === true
		)
			return runningExecutionReceipt(executionId, { roundTrip: trip });
		const { stdoutTail, stderrTail, ...receipt } = result;
		const running =
			result.running === true &&
			result.terminal !== true &&
			result.ok !== false;
		return {
			...receipt,
			...(running
				? runningExecutionReceipt(executionId, {
						roundTrip: trip,
						startedAt: result.startedAt,
					})
				: {}),
			executionId,
			roundTrip: trip,
			stdout: stdoutTail ?? result.stdout ?? "",
			stderr: stderrTail ?? result.stderr ?? "",
		};
	}
	async execution(id: string, cancel: boolean): Promise<unknown> {
		const environment = await this.store.get<ComputerEnvironment>(
			`${this.key}:execution:${id}`,
		);
		if (!environment)
			return {
				ok: false,
				error: "Execution does not belong to this computer.",
			};
		// Collecting a command costs real time too — a status read, and sometimes
		// a bounded idle — and none of it used to be measured. A detached command
		// collected later was invisible to every stopwatch this file kept.
		const dispatchedAt = Date.now();
		let result = record(
			await (cancel
				? this.actions.cancel(environment, id)
				: this.actions.read(environment, id)),
		);
		const dispatchedUntil = Date.now();
		let waitMs = 0;
		if (
			!cancel &&
			result.running === true &&
			result.terminal !== true &&
			result.ok !== false
		) {
			// Keep an unchanged running process from consuming a model round every
			// few seconds. One bounded wait and one refresh, never an API busy loop.
			await this.wait(15_000);
			result = record(await this.actions.read(environment, id));
			waitMs = Date.now() - dispatchedUntil;
		}
		await this.observeLiveReceipt(environment, result);
		// A collected terminal command, and a confirmed cancel, both settle the
		// promised notification here: the model already has the answer.
		if (result.terminal === true || (cancel && result.ok !== false))
			await this.watch?.collected(id);
		return this.result(id, result, {
			cancel,
			segments: {
				containerWaitedMs:
					result.requestTimedOut === true ? undefined : result.waitedMs,
				dispatchMs: dispatchedUntil - dispatchedAt,
				startedAt: Date.now(),
				waitMs,
			},
		});
	}
}

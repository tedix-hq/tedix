import {
	commandWithEnvironment,
	formatExecutionResult,
	hashExecutionInput,
	type ComputerExecInput,
	type DetachedExecutionWatch,
} from "./computer-environment-execution-support";
import {
	computerEffectKey,
	executionOutcome,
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
		const inputHash = await hashExecutionInput(input);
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
		const dispatched: ComputerEffect = {
			scopeKey: this.key,
			executionId: id,
			environment,
			inputHash,
		};
		await this.store.put(effectKey, dispatched);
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
					command: commandWithEnvironment(input),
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
			// A short command's result arrives with the start reply. Otherwise wait
			// container-side, which avoids Durable Object polling. The wait transport
			// adds 5s to this budget; neither deadline kills the process.
			let result = record(started.completed);
			if (result.terminal !== true) {
				result = record(await this.actions.wait(environment, id, 90_000));
				await this.observeLiveReceipt(environment, result);
			}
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
			// The model holds the terminal receipt, so no wake is owed for it, and
			// the turn's effect check needs no second status read.
			await this.store.put<ComputerEffect>(effectKey, {
				...dispatched,
				outcome: executionOutcome(result),
			});
			await this.watch?.collected(id);
			return formatExecutionResult(id, result, {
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
		return formatExecutionResult(id, result, {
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

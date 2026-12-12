import {
	ComputerLeasePreparation,
	type OpenContext,
} from "./computer-environment-lease";
import {
	record,
	roundTrip,
	runningExecutionReceipt,
	computerEffectKey,
	isTransientAuthorityUnavailable,
	workAuthorityUnavailableResult,
	type ExecRoundTrip,
	type ComputerEffect,
} from "./computer-environment-receipts";
import {
	AcquisitionDeadline,
	ComputerAcquisitionDeadline,
	beginComputerAcquisition,
	computerAcquisitionKey,
	withAcquisitionLock,
	type AcquisitionWorkAuthority,
	type ComputerAcquisition,
} from "./computer-acquisition";
import {
	buildCodeSearchCommand,
	codeSearchResult,
	normalizeCodeSearchInput,
	parseCodeSearchOutput,
	shellQuote,
	type CodeSearchInput,
} from "./computer-code-search";
import { sha256Hex } from "@tedix/worker-kit/crypto";

export interface ComputerEnvironment {
	leaseId: string;
	workstationId?: string;
	cwd: string;
	preparation: "shell" | "repository";
	ready: boolean;
	checkedAt?: number;
	/** When this task acquired the lease; how long a cold start has had. */
	openedAt?: number;
	/** One bounded preparation window after a previously ready native body is revalidated. */
	revalidationStartedAt?: number;
	/** Stable within this acquisition until native refresh has proved ready. */
	revalidationId?: string;
}
export interface ComputerEnvironmentStore {
	get<T>(key: string): Promise<T | undefined>;
	put<T>(key: string, value: T): Promise<unknown>;
	delete(key: string): Promise<unknown>;
}
export interface ComputerEnvironmentActions {
	open(
		preparation: ComputerEnvironment["preparation"],
		executionId: string,
		work: AcquisitionWorkAuthority | null,
		confirmed?: (receipt: unknown) => Promise<void>,
	): Promise<unknown>;
	close(environment: ComputerEnvironment): Promise<unknown>;
	status(
		environment: ComputerEnvironment,
		timeoutMs?: number,
		/** Existing selections need active same-lease reconciliation, not old D1 readiness. */
		refreshNative?: boolean,
	): Promise<unknown>;
	files(
		environment: ComputerEnvironment,
		operation: string,
		input: Record<string, unknown>,
	): Promise<unknown>;
	start(
		environment: ComputerEnvironment,
		input: {
			command: string;
			cwd: string;
			processId: string;
			timeoutMs?: number;
		},
	): Promise<unknown>;
	read(environment: ComputerEnvironment, id: string): Promise<unknown>;
	wait(
		environment: ComputerEnvironment,
		id: string,
		timeoutMs: number,
	): Promise<unknown>;
	cancel(environment: ComputerEnvironment, id: string): Promise<unknown>;
	devServer?(
		environment: ComputerEnvironment,
		input: { command: string; port: number; processId: string },
	): Promise<unknown>;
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

type PendingOpen = Promise<unknown> & {
	ownerRunId?: string;
	preparation?: ComputerEnvironment["preparation"];
	callId?: string;
};
const openings = new WeakMap<
	ComputerEnvironmentStore,
	Map<string, PendingOpen>
>();
const closings = new WeakMap<
	ComputerEnvironmentStore,
	Map<string, Promise<unknown>>
>();
const executions = new WeakMap<
	ComputerEnvironmentStore,
	Map<string, Promise<unknown>>
>();
const UNCONFIRMED_READINESS =
	"Computer readiness and ownership are unconfirmed after the foreground deadline; reopen this same acquisition, do not reprovision";

/** One explicit filesystem selection per immutable conversation/Work scope. */
export class ComputerEnvironmentController {
	/** Stable identity of this filesystem selection; keys its read evidence. */
	get scopeKey(): string {
		return this.key;
	}
	constructor(
		private readonly store: ComputerEnvironmentStore,
		private readonly key: string,
		private readonly actions: ComputerEnvironmentActions,
		private readonly wait: (ms: number) => Promise<void> = (ms) =>
			new Promise((resolve) => setTimeout(resolve, ms)),
		private readonly ownerRunId?: string,
		private readonly watch?: DetachedExecutionWatch,
		private readonly acquisition: {
			budgetMs?: number;
			now?: () => number;
			captureAuthority?: () => Promise<AcquisitionWorkAuthority | null>;
		} = {},
	) {}
	async hasEffect(toolCallId: string): Promise<boolean> {
		return Boolean(await this.store.get(computerEffectKey(toolCallId)));
	}

	async selected(): Promise<ComputerEnvironment | undefined> {
		await openings.get(this.store)?.get(this.key);
		const environment = await this.store.get<ComputerEnvironment>(this.key);
		if (!environment && (await this.store.get(`${this.key}:generation`)))
			throw new Error(
				"Computer provisioning outcome is unresolved. Reconcile the original outcome before accessing files; do not reprovision.",
			);
		return environment;
	}
	async open(
		preparation?: ComputerEnvironment["preparation"],
		callId?: string,
	): Promise<unknown> {
		let pending = openings.get(this.store);
		if (!pending) {
			pending = new Map();
			openings.set(this.store, pending);
		}
		const existing = pending.get(this.key);
		if (existing) {
			if (
				existing.ownerRunId !== this.ownerRunId ||
				existing.preparation !== preparation ||
				existing.callId !== callId
			)
				throw new Error(
					"A different Computer acquisition is already in progress",
				);
			return existing;
		}
		const leasePreparation = new ComputerLeasePreparation(
			this.store,
			this.key,
			this.actions,
		);
		const budgetMs = this.acquisition.budgetMs ?? 20_000;
		const context: OpenContext = {
			deadline: new AcquisitionDeadline(budgetMs, this.acquisition.now),
		};
		const operation = (async () => {
			await closings.get(this.store)?.get(this.key);
			context.deadline.check();
			let environment = await this.store.get<ComputerEnvironment>(this.key);
			context.refreshNative = Boolean(environment);
			context.deadline.check();
			let work: AcquisitionWorkAuthority | null;
			try {
				work = (await this.acquisition.captureAuthority?.()) ?? null;
			} catch (error) {
				if (isTransientAuthorityUnavailable(error)) {
					return workAuthorityUnavailableResult(environment);
				}
				throw error;
			}
			context.work = work;
			context.deadline.check();
			if (
				environment &&
				work &&
				(await this.store.get(`${this.key}:owner`)) !== this.ownerRunId
			) {
				return {
					ok: false,
					ready: false,
					dependency: "computer_attempt_ownership",
					error: "Selected Computer acquisition belongs to another run",
					instruction:
						"Retain the original acquisition and lease. Reconcile its original Work Attempt before continuing; this call will not adopt or replace it.",
				};
			}
			if (environment && work) {
				context.initialStatus = record(
					await this.actions.status(
						{ ...environment },
						context.deadline.remaining(),
						false,
					),
				);
				context.deadline.check();
				const lease = record(context.initialStatus.workstationLease);
				if (
					lease.id !== environment.leaseId ||
					lease.workItemId !== work.workItemId ||
					lease.attemptId !== work.attemptId
				)
					return {
						ok: false,
						ready: false,
						dependency: "computer_attempt_ownership",
						error:
							"Selected Computer lease does not confirm this Work and Attempt",
						instruction:
							"Retain the original acquisition and lease. Resolve its Work and Attempt ownership before continuing; no new acquisition receipt or replacement was created.",
					};
			}
			if (
				environment?.preparation === "repository" &&
				preparation === "shell" &&
				(await this.store.get(`${this.key}:repositoryFailed`)) ===
					environment.leaseId
			)
				environment =
					await leasePreparation.useFailedCheckoutAsShell(environment);
			const mode = preparation ?? environment?.preparation ?? "shell";
			if (environment && environment.preparation !== mode)
				return {
					ok: false,
					error:
						"This task already has a computer with another preparation mode.",
				};
			const previous = callId
				? await this.store.get<ComputerAcquisition>(
						computerAcquisitionKey(callId),
					)
				: undefined;
			context.deadline.check();
			if (
				previous &&
				(previous.scopeKey !== this.key ||
					previous.ownerRunId !== (this.ownerRunId ?? null) ||
					previous.preparation !== mode ||
					JSON.stringify(previous.work) !== JSON.stringify(work))
			)
				throw new Error("Conflicting Computer acquisition identity");
			if (previous && !previous.confirmed)
				throw new Error(
					"Computer provisioning outcome is unknown; do not reprovision",
				);
			context.replay = Boolean(previous);
			await withAcquisitionLock(this.store, this.key, async () => {
				context.deadline.check();
				let generation = await this.store.get<string>(`${this.key}:generation`);
				const selected = await this.store.get<ComputerEnvironment>(this.key);
				context.deadline.check();
				if (selected?.leaseId !== environment?.leaseId)
					throw new Error("Computer selection changed during acquisition");
				if (
					environment &&
					work &&
					(await this.store.get(`${this.key}:owner`)) !== this.ownerRunId
				)
					throw new Error(
						"Computer acquisition owner changed during continuation",
					);
				if (!environment && generation)
					throw new Error(
						"Computer provisioning outcome is unknown; do not reprovision",
					);
				if (environment && !generation)
					throw new Error("Selected Computer has no acquisition generation");
				if (
					previous &&
					(previous.generation !== generation ||
						previous.confirmed?.leaseId !== environment?.leaseId ||
						(await this.store.get(`${this.key}:owner`)) !== this.ownerRunId)
				)
					throw new Error("Computer acquisition owner or generation changed");
				context.deadline.check();
				generation ??= `computer-${crypto.randomUUID()}`;
				context.generation = generation;
				context.scopeOwner =
					this.ownerRunId ??
					(await this.store.get<string>(`${this.key}:owner`));
				if (callId)
					context.intent = await beginComputerAcquisition(this.store, {
						callId,
						scopeKey: this.key,
						ownerRunId: this.ownerRunId ?? null,
						generation,
						preparation: mode,
						work,
					});
				context.deadline.check();
				await this.store.put(`${this.key}:generation`, generation);
				context.deadline.check();
				if (this.ownerRunId)
					await this.store.put(`${this.key}:owner`, this.ownerRunId);
			});
			let result = record(await leasePreparation.acquire(mode, context));
			while (result.ok === true && result.ready === false) {
				await this.wait(Math.min(1_000, context.deadline.remaining()));
				context.deadline.check();
				result = record(await leasePreparation.acquire(mode, context));
			}
			return context.retained
				? {
						...result,
						retainedLeaseId: context.retained.leaseId,
						retainedLeaseStatus: context.retained.leaseStatus,
						recoveryNotice:
							"The failed environment is retained; uncheckpointed files were not copied to the replacement.",
					}
				: result;
		})();
		const opening = Object.assign(
			(async () => {
				try {
					return await context.deadline.run(operation);
				} catch (error) {
					if (!(error instanceof ComputerAcquisitionDeadline)) throw error;
					if (!context.confirmed)
						throw new Error(
							context.generation
								? "Computer provisioning outcome is unknown after the foreground deadline; do not reprovision"
								: "Computer acquisition did not start before the foreground deadline",
						);
					// The expired budget cannot authorize another storage read. Keep
					// the durable acquisition, but do not claim its current ownership.
					return {
						ok: false,
						ready: false,
						waitedMs: budgetMs,
						dependency: "native_readiness_receipt",
						...(context.lastObservation?.leaseId === context.confirmed.leaseId
							? { lastObservation: context.lastObservation }
							: {}),
						error: UNCONFIRMED_READINESS,
						instruction: `Computer readiness is unknown after a ${Math.round(budgetMs / 1000)}s foreground wait. This timeout does not prove boot progress. Call open_computer again with the same arguments to observe this acquisition; use it only after ready:true, and resolve any returned dependency before retrying.`,
					};
				}
			})(),
			{ ownerRunId: this.ownerRunId, preparation, callId },
		);
		pending.set(this.key, opening);
		try {
			return await opening;
		} finally {
			if (pending.get(this.key) === opening) pending.delete(this.key);
		}
	}
	async finish(runId: string): Promise<unknown> {
		return this.close(runId);
	}
	async close(expectedOwner?: string): Promise<unknown> {
		let pending = closings.get(this.store);
		if (!pending) {
			pending = new Map();
			closings.set(this.store, pending);
		}
		const existing = pending.get(this.key);
		if (existing) return existing;
		const closing = (async () => {
			const environment = await this.selected();
			if (
				expectedOwner &&
				(await this.store.get(`${this.key}:owner`)) !== expectedOwner
			)
				return { ok: true, closed: false };
			if (!environment)
				return {
					ok: true,
					closed: false,
					message: "No open computer for this scope",
				};
			const receipt = record(await this.actions.close(environment));
			if (receipt.ok !== true) return receipt;
			const leaseId = receipt.leaseId;
			if (
				typeof leaseId !== "string" ||
				!["released", "expired", "blocked"].includes(
					String(receipt.leaseStatus),
				)
			)
				return {
					ok: true,
					closed: false,
					leaseId: environment.leaseId,
					message: "Computer lease was not confirmed terminal",
				};
			await withAcquisitionLock(this.store, this.key, async () => {
				const selected = await this.store.get<ComputerEnvironment>(this.key);
				const owner = await this.store.get(`${this.key}:owner`);
				if (
					selected?.leaseId !== environment.leaseId ||
					(expectedOwner && owner !== expectedOwner)
				)
					throw new Error("Computer selection changed during release");
				await this.store.delete(this.key);
				await this.store.delete(`${this.key}:generation`);
				await this.store.delete(`${this.key}:owner`);
				await this.store.delete(`${this.key}:search-engine`);
			});
			return { ok: true, closed: true, leaseId };
		})();
		pending.set(this.key, closing);
		try {
			return await closing;
		} finally {
			pending.delete(this.key);
		}
	}

	async file(
		operation: string,
		input: Record<string, unknown>,
	): Promise<unknown> {
		const ready = await this.ready();
		if (!ready.environment) return { ...record(ready.result), operation };
		return this.fileIn(ready.environment, operation, input);
	}
	async devServer(command: string, port: number, toolCallId: string) {
		const ready = await this.ready();
		if (!ready.environment) return ready.result;
		if (!this.actions.devServer)
			return { ok: false, error: "Computer previews are unavailable." };
		const processId = `preview-${(await sha256Hex(toolCallId)).slice(0, 32)}`;
		const receipt = record(
			await this.actions.devServer(ready.environment, {
				command,
				port,
				processId,
			}),
		);
		await this.observeLiveReceipt(ready.environment, receipt);
		const preview = record(receipt.preview);
		return {
			ok: receipt.ok === true && typeof preview.browserUrl === "string",
			port,
			processId,
			browserUrl: preview.browserUrl ?? null,
			expiresAt: record(preview.declaration).expiresAt ?? null,
			error:
				receipt.error ??
				(preview.browserUrl ? null : "No browser link was issued."),
		};
	}
	async fileIn(
		environment: ComputerEnvironment,
		operation: string,
		input: Record<string, unknown>,
	): Promise<unknown> {
		const path = typeof input.path === "string" ? input.path : environment.cwd;
		const receipt = record(
			await this.actions.files(environment, operation, {
				...input,
				path: path.startsWith("/") ? path : `${environment.cwd}/${path}`,
			}),
		);
		await this.observeLiveReceipt(environment, receipt);
		return { ...receipt, operation };
	}
	/**
	 * A resolved native receipt is fresher readiness evidence than the status
	 * read a stale selection would re-run: the body just answered. Stamp that
	 * observation forward so work that is actively reading or executing does not
	 * reopen into another native refresh on its next call. A transport timeout
	 * carries no answer and stamps nothing; a concurrent revalidation keeps its
	 * own pending ready bit.
	 */
	private async observeLiveReceipt(
		environment: ComputerEnvironment,
		receipt: Record<string, unknown>,
	): Promise<void> {
		if (receipt.requestTimedOut === true) return;
		await withAcquisitionLock(this.store, this.key, async () => {
			const current = await this.store.get<ComputerEnvironment>(this.key);
			if (current?.leaseId !== environment.leaseId || !current.ready) return;
			const checkedAt = Date.now();
			if ((current.checkedAt ?? 0) >= checkedAt) return;
			await this.store.put(this.key, { ...current, checkedAt });
		});
	}
	private async ready(): Promise<{
		environment?: ComputerEnvironment;
		result?: unknown;
	}> {
		await closings.get(this.store)?.get(this.key);
		let environment = await this.selected();
		if (!environment)
			return { result: { ok: false, error: "Open a computer first." } };
		const owner = await this.store.get(`${this.key}:owner`);
		if (this.ownerRunId && owner !== this.ownerRunId) {
			let work: AcquisitionWorkAuthority | null | undefined;
			try {
				work = await new AcquisitionDeadline(
					this.acquisition.budgetMs ?? 20_000,
					this.acquisition.now,
				).run(Promise.resolve(this.acquisition.captureAuthority?.()));
			} catch (error) {
				if (isTransientAuthorityUnavailable(error)) {
					return { result: workAuthorityUnavailableResult(environment, false) };
				}
				throw error;
			}
			if (work)
				return {
					result: {
						ok: false,
						ready: false,
						executed: false,
						dependency: "computer_attempt_ownership",
						error: "Selected Computer acquisition belongs to another run",
						instruction:
							"Retain the original acquisition and lease. Reconcile its original Work Attempt before executing; this operation was not performed.",
					},
				};
		}
		environment = await withAcquisitionLock(this.store, this.key, async () => {
			const current = await this.store.get<ComputerEnvironment>(this.key);
			if (
				current?.leaseId !== environment!.leaseId ||
				(await this.store.get(`${this.key}:owner`)) !== owner
			)
				throw new Error("Computer selection changed before operation");
			if (this.ownerRunId)
				await this.store.put(`${this.key}:owner`, this.ownerRunId);
			const selected = { ...current };
			if (selected.ready && Date.now() - (selected.checkedAt ?? 0) > 30_000) {
				selected.ready = false;
				await this.store.put(this.key, selected);
			}
			return selected;
		});
		if (!environment.ready) {
			let result = record(await this.open(environment.preparation));
			// Native revalidation can outlast two foreground waits. Keep the same
			// acquisition for at most three waits, before dispatching any effect.
			for (
				let resumed = 0;
				resumed < 2 && result.error === UNCONFIRMED_READINESS;
				resumed++
			)
				result = record(await this.open(environment.preparation));
			if (result.ready !== true)
				return {
					result: {
						...result,
						ok: false,
						executed: false,
						...(result.ok === true
							? {
									pending: true,
									instruction:
										"Computer is still starting. This operation was NOT performed. Call open_computer until ready, then retry this operation.",
								}
							: {}),
					},
				};
		}
		return { environment: (await this.selected())! };
	}
	/** One structured search pass over the selected computer's files. */
	async codeSearch(input: CodeSearchInput): Promise<unknown> {
		const search = normalizeCodeSearchInput(input);
		const ready = await this.ready();
		if (!ready.environment) return record(ready.result);
		const result = record(
			await this.exec({
				command: buildCodeSearchCommand(search),
				cwd: ready.environment.cwd,
				timeoutMs: 120_000,
			}),
		);
		if (result.terminal !== true) return { ...result, engine: "rg" };
		if (result.ok === false) return { ...result, engine: "rg" };
		return codeSearchResult(
			search,
			parseCodeSearchOutput(
				String(result.stdout ?? ""),
				String(result.stderr ?? ""),
				search.limit,
			),
		);
	}

	async exec(
		input: {
			command: string;
			env?: Record<string, string>;
			cwd?: string;
			timeoutMs?: number;
		},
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
		input: {
			command: string;
			env?: Record<string, string>;
			cwd?: string;
			timeoutMs?: number;
		},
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

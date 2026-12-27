import { ComputerLeasePreparation } from "./computer-lease-preparation";
import { isCheckoutFailed } from "./computer-lease-preparation-validation";
import {
	computerEnvironmentKey,
	type OpenContext,
} from "./computer-environment-context";
import {
	record,
	computerEffectKey,
	isTransientAuthorityUnavailable,
	workAuthorityUnavailableResult,
} from "./computer-environment-receipts";
import {
	AcquisitionDeadline,
	ComputerAcquisitionDeadline,
	beginComputerAcquisition,
	computerAcquisitionKey,
	withAcquisitionLock,
	type ComputerAcquisition,
} from "./computer-acquisition";
import {
	buildCodeSearchCommand,
	codeSearchResult,
	normalizeCodeSearchInput,
	parseCodeSearchOutput,
	type CodeSearchInput,
} from "./computer-code-search";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { ComputerEnvironmentExecution } from "./computer-environment-execution";
import type {
	ComputerExecInput,
	DetachedExecutionWatch,
} from "./computer-environment-execution-support";
import type {
	AcquisitionWorkAuthority,
	ComputerEnvironment,
	ComputerEnvironmentActions,
	ComputerEnvironmentStore,
} from "./computer-environment-types";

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
const OPEN_COMPUTER_WAIT_MS = 5 * 60_000;
const OPERATION_READINESS_WAIT_MS = 20_000;
// A confirmed computer is trusted this long without another native refresh.
// Every command still checks its lease and checkout before it starts, and an
// idle computer keeps its disk when it sleeps after nine minutes.
const READY_CONFIRMATION_MS = 5 * 60_000;
const UNCONFIRMED_READINESS =
	"Computer readiness and ownership are unconfirmed after the foreground deadline; reopen this same acquisition, do not reprovision";

/** One explicit filesystem selection per immutable conversation/Work scope. */
export class ComputerEnvironmentController {
	private readonly commands: ComputerEnvironmentExecution;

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
		watch?: DetachedExecutionWatch,
		private readonly acquisition: {
			budgetMs?: number;
			now?: () => number;
			captureAuthority?: () => Promise<AcquisitionWorkAuthority | null>;
		} = {},
	) {
		this.commands = new ComputerEnvironmentExecution(
			store,
			key,
			actions,
			wait,
			() => this.ready(),
			(environment, receipt) => this.observeLiveReceipt(environment, receipt),
			watch,
		);
	}
	async hasEffect(toolCallId: string): Promise<boolean> {
		return Boolean(await this.store.get(computerEffectKey(toolCallId)));
	}

	async selected(): Promise<ComputerEnvironment | undefined> {
		await openings.get(this.store)?.get(this.key);
		const environment = await this.store.get<ComputerEnvironment>(this.key);
		if (
			!environment &&
			(await this.store.get(computerEnvironmentKey(this.key, "generation")))
		)
			throw new Error(
				"Computer provisioning outcome is unresolved. Reconcile the original outcome before accessing files; do not reprovision.",
			);
		return environment;
	}
	open(
		preparation?: ComputerEnvironment["preparation"],
		callId?: string,
	): Promise<unknown> {
		return this.acquire(preparation, callId, OPEN_COMPUTER_WAIT_MS);
	}

	private async acquire(
		preparation: ComputerEnvironment["preparation"] | undefined,
		callId: string | undefined,
		defaultBudgetMs: number,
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
		const budgetMs = this.acquisition.budgetMs ?? defaultBudgetMs;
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
				preparation === "repository" &&
				this.acquisition.captureAuthority &&
				!work
			)
				return {
					ok: false,
					ready: false,
					dependency: "repository_work_item_required",
					error: "A repository checkout requires a Work Item.",
					instruction:
						"GitHub checkout access is only available to runs backed by a Work Item. To open a shell without a checkout, call open_computer({ repository: false }).",
				};
			if (
				environment &&
				work &&
				(await this.store.get(computerEnvironmentKey(this.key, "owner"))) !==
					this.ownerRunId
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
			// Ask the computer itself: an earlier open may never have seen its
			// checkout fail.
			if (
				environment?.preparation === "repository" &&
				preparation === "shell" &&
				isCheckoutFailed(
					(context.initialStatus ??= record(
						await this.actions.status(
							{ ...environment },
							context.deadline.remaining(),
							false,
						),
					)),
				)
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
				const generationKey = computerEnvironmentKey(this.key, "generation");
				const ownerKey = computerEnvironmentKey(this.key, "owner");
				let generation = await this.store.get<string>(generationKey);
				const selected = await this.store.get<ComputerEnvironment>(this.key);
				context.deadline.check();
				if (selected?.leaseId !== environment?.leaseId)
					throw new Error("Computer selection changed during acquisition");
				if (
					environment &&
					work &&
					(await this.store.get(ownerKey)) !== this.ownerRunId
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
						(await this.store.get(ownerKey)) !== this.ownerRunId)
				)
					throw new Error("Computer acquisition owner or generation changed");
				context.deadline.check();
				generation ??= `computer-${crypto.randomUUID()}`;
				context.generation = generation;
				context.scopeOwner =
					this.ownerRunId ?? (await this.store.get<string>(ownerKey));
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
				await this.store.put(generationKey, generation);
				context.deadline.check();
				if (this.ownerRunId) await this.store.put(ownerKey, this.ownerRunId);
			});
			let result = record(await leasePreparation.acquire(mode, context));
			const startedAt = context.deadline.at - budgetMs;
			let authorityCheckedAt = startedAt;
			while (result.ok === true && result.ready === false) {
				const remaining = context.deadline.remaining();
				const interval =
					budgetMs - remaining < OPERATION_READINESS_WAIT_MS ? 1_000 : 3_000;
				await this.wait(Math.min(interval, remaining));
				const now = context.deadline.at - context.deadline.remaining();
				if (now - authorityCheckedAt >= OPERATION_READINESS_WAIT_MS) {
					const current = (await this.acquisition.captureAuthority?.()) ?? null;
					if (JSON.stringify(current) !== JSON.stringify(work))
						throw new Error(
							"Computer acquisition Work authority changed while waiting for readiness",
						);
					authorityCheckedAt = now;
				}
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
						instruction: `Computer readiness could not be confirmed within ${Math.round(budgetMs / 1000)}s. Report the last observed provisioning state and resolve any reported dependency. The call retained the original acquisition.`,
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
				(await this.store.get(computerEnvironmentKey(this.key, "owner"))) !==
					expectedOwner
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
				const owner = await this.store.get(
					computerEnvironmentKey(this.key, "owner"),
				);
				if (
					selected?.leaseId !== environment.leaseId ||
					(expectedOwner && owner !== expectedOwner)
				)
					throw new Error("Computer selection changed during release");
				await this.store.delete(this.key);
				await this.store.delete(computerEnvironmentKey(this.key, "generation"));
				await this.store.delete(computerEnvironmentKey(this.key, "owner"));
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
	 * own pending ready bit. A refusal because the checkout is gone withdraws the
	 * confirmation, so the next operation refreshes the computer first.
	 */
	private async observeLiveReceipt(
		environment: ComputerEnvironment,
		receipt: Record<string, unknown>,
	): Promise<void> {
		if (receipt.requestTimedOut === true) return;
		const checkoutLost =
			receipt.status === 409 &&
			String(record(receipt.body).error).startsWith("repo_not_ready");
		await withAcquisitionLock(this.store, this.key, async () => {
			const current = await this.store.get<ComputerEnvironment>(this.key);
			if (current?.leaseId !== environment.leaseId || !current.ready) return;
			if (checkoutLost) {
				await this.store.put(this.key, { ...current, ready: false });
				return;
			}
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
		const ownerKey = computerEnvironmentKey(this.key, "owner");
		const owner = await this.store.get(ownerKey);
		if (this.ownerRunId && owner !== this.ownerRunId) {
			let work: AcquisitionWorkAuthority | null | undefined;
			try {
				work = await new AcquisitionDeadline(
					this.acquisition.budgetMs ?? OPERATION_READINESS_WAIT_MS,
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
				(await this.store.get(ownerKey)) !== owner
			)
				throw new Error("Computer selection changed before operation");
			if (this.ownerRunId) await this.store.put(ownerKey, this.ownerRunId);
			const selected = { ...current };
			if (
				selected.ready &&
				Date.now() - (selected.checkedAt ?? 0) > READY_CONFIRMATION_MS
			) {
				selected.ready = false;
				await this.store.put(this.key, selected);
			}
			return selected;
		});
		if (!environment.ready) {
			const revalidate = () =>
				this.acquire(
					environment.preparation,
					undefined,
					OPERATION_READINESS_WAIT_MS,
				);
			let result = record(await revalidate());
			// Native revalidation can outlast two foreground waits. Keep the same
			// acquisition for at most three waits, before dispatching any effect.
			for (
				let resumed = 0;
				resumed < 2 && result.error === UNCONFIRMED_READINESS;
				resumed++
			)
				result = record(await revalidate());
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

	exec(input: ComputerExecInput, toolCallId?: string): Promise<unknown> {
		return this.commands.exec(input, toolCallId);
	}

	execution(id: string, cancel: boolean): Promise<unknown> {
		return this.commands.execution(id, cancel);
	}
}

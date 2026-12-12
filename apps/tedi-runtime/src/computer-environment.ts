import {
	record,
	safeGitHubCredentialStatus,
	roundTrip,
	runningExecutionReceipt,
	DEAD_LEASE_STATUSES,
	leaseWaitedMs,
	failedLeaseFromStatus,
	computerEffectKey,
	isTransientAuthorityUnavailable,
	workAuthorityUnavailableResult,
	type ExecRoundTrip,
	type ComputerEffect,
} from "./computer-environment-receipts";
import { workstationPreparationObservation } from "./workstation-provisioning-attempt";
import {
	AcquisitionDeadline,
	REPOSITORY_STARTING_INSTRUCTION,
	ComputerAcquisitionDeadline,
	beginComputerAcquisition,
	confirmComputerAcquisition,
	replaceComputerAcquisition,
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
interface Actions {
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

/**
 * How many replacement leases one task may open automatically.
 *
 * Two, because the observed failure replayed forever while one fresh lease was
 * always enough, and a body failing for a genuinely environmental reason must
 * stop rather than churn containers on every turn.
 */
const MAX_AUTOMATIC_LEASE_RECOVERIES = 2;

type PendingOpen = Promise<unknown> & {
	ownerRunId?: string;
	preparation?: ComputerEnvironment["preparation"];
	callId?: string;
};
interface OpenContext {
	initialStatus?: Record<string, unknown>;
	lastObservation?: ReturnType<typeof workstationPreparationObservation>;
	refreshNative?: boolean;
	deadline: AcquisitionDeadline;
	generation?: string;
	intent?: ComputerAcquisition;
	confirmed?: ComputerEnvironment;
	replay?: boolean;
	scopeOwner?: string;
	retained?: { leaseId: string; leaseStatus: string };
	work?: AcquisitionWorkAuthority | null;
}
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
const SHELL_CWD = "/home/tedi/workstation";
const REPOSITORY_FAILED_INSTRUCTION =
	"Repository preparation failed. This computer is retained and its shell still works: call open_computer({ repository: false }) to keep using it without the checkout, or call open_computer({ repository: true }) again to retry the checkout.";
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
		private readonly actions: Actions,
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
				environment = await this.useFailedCheckoutAsShell(environment);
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
			let result = record(await this.acquire(mode, context));
			while (result.ok === true && result.ready === false) {
				await this.wait(Math.min(1_000, context.deadline.remaining()));
				context.deadline.check();
				result = record(await this.acquire(mode, context));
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

	/**
	 * A terminally failed checkout must not strand its lease: the body and its
	 * tools still work. Reselect the same lease as a shell so exec and file tools
	 * run in the workspace without the checkout.
	 */
	private async useFailedCheckoutAsShell(
		environment: ComputerEnvironment,
	): Promise<ComputerEnvironment> {
		return withAcquisitionLock(this.store, this.key, async () => {
			const current = await this.store.get<ComputerEnvironment>(this.key);
			if (current?.leaseId !== environment.leaseId)
				throw new Error("Computer selection changed during acquisition");
			const shell: ComputerEnvironment = {
				...current,
				preparation: "shell",
				cwd: SHELL_CWD,
				ready: false,
			};
			await this.store.put(this.key, shell);
			await this.store.delete(`${this.key}:repositoryFailed`);
			return shell;
		});
	}

	/**
	 * A native refresh that ended without readiness is evidence for that refresh
	 * only. Keeping its id would make every later call observe the same terminal
	 * fiber and repeat its error without asking the body again. Drop the id so
	 * the next call mints a fresh refresh; readiness still comes only from a new
	 * native receipt, and the persisted grace window is kept.
	 */
	private async forgetFailedRevalidation(
		environment: ComputerEnvironment,
	): Promise<void> {
		const failedId = environment.revalidationId;
		if (!failedId) return;
		await withAcquisitionLock(this.store, this.key, async () => {
			const current = await this.store.get<ComputerEnvironment>(this.key);
			if (
				current?.leaseId !== environment.leaseId ||
				current.revalidationId !== failedId
			)
				return;
			const { revalidationId: _failed, ...rest } = current;
			await this.store.put(this.key, rest);
		});
	}

	private async assertOpenScope(context: OpenContext) {
		context.deadline.check();
		const [owner, generation] = await Promise.all([
			this.store.get<string>(`${this.key}:owner`),
			this.store.get<string>(`${this.key}:generation`),
		]);
		context.deadline.check();
		if (owner !== context.scopeOwner || generation !== context.generation)
			throw new Error("Computer acquisition owner or generation changed");
	}

	private async confirmOpen(
		context: OpenContext,
		preparation: ComputerEnvironment["preparation"],
		value: unknown,
	) {
		const receipt = record(value);
		const rootId = receipt.leaseId;
		const nestedId = record(receipt.workstationLease).id;
		if (receipt.ok !== true) return;
		if (rootId !== undefined && nestedId !== undefined && rootId !== nestedId)
			throw new Error("Computer acquisition returned conflicting leases");
		const leaseId = rootId ?? nestedId;
		if (typeof leaseId !== "string" || !leaseId.trim())
			throw new Error("Computer acquisition lacks a confirmed lease");
		await withAcquisitionLock(this.store, this.key, async () => {
			await this.assertOpenScope(context);
			if (context.confirmed && context.confirmed.leaseId !== leaseId)
				throw new Error("Computer acquisition returned conflicting leases");
			const environment: ComputerEnvironment = {
				leaseId,
				workstationId:
					typeof receipt.workstationId === "string"
						? receipt.workstationId
						: undefined,
				cwd: SHELL_CWD,
				preparation,
				ready: false,
				openedAt: Date.now(),
			};
			context.deadline.check();
			await this.store.put(this.key, environment);
			context.deadline.check();
			if (context.intent)
				await confirmComputerAcquisition(
					this.store,
					context.intent,
					environment,
				);
			context.deadline.check();
			context.confirmed = environment;
		});
	}

	/**
	 * Retain a prior body and clear the selection so the next acquire opens fresh.
	 *
	 * Its execution receipts and uncheckpointed files are KEPT. A replacement
	 * never inherits them, including when a successor Attempt requires a new lease.
	 */
	private async retainPriorEnvironment(
		prior: ComputerEnvironment,
		leaseStatus: string,
	): Promise<void> {
		await this.store.put(`${this.key}:retained:${prior.leaseId}`, {
			environment: prior,
			status: leaseStatus,
			retainedAt: Date.now(),
		});
		await this.store.delete(`${this.key}:generation`);
		await this.store.delete(this.key);
	}

	/**
	 * Replace a lease that can no longer serve work.
	 *
	 * Why this is automatic: a lease that reached `blocked` was never retried,
	 * never expired and never released, and the selection lives in Durable Object
	 * storage keyed by the Work Item — so every later delegation of that Work Item
	 * re-read the same dead lease and replayed its last readiness text forever. In
	 * production that text was "GitHub credentials are required before the repo
	 * can be prepared", which sent operators to fix a credential that was already
	 * correct: the same tedi in the same minute opened a computer successfully
	 * without the Work Item, and the same task against a NEW Work Item ran fine.
	 * The credential was never the problem; the stranded lease was.
	 *
	 * BOUNDED, because a body that fails for a real environmental reason would
	 * otherwise replace itself on every turn. Past the bound the refusal names the
	 * lease and how many replacements were already tried, and demotes the body's
	 * own message to a diagnostic rather than presenting it as the cause.
	 */
	private async prepareReplacement(
		prior: ComputerEnvironment,
		failure: { leaseStatus: string; bodyError: string | null },
		context: OpenContext,
	): Promise<Record<string, unknown> | undefined> {
		const recoveryKey = `${this.key}:recoveries`;
		const attempts = (await this.store.get<number>(recoveryKey)) ?? 0;
		if (attempts >= MAX_AUTOMATIC_LEASE_RECOVERIES) {
			return {
				ok: false,
				ready: false,
				blockedLeaseId: prior.leaseId,
				blockedLeaseStatus: failure.leaseStatus,
				recoveryAttempts: attempts,
				bodyError: failure.bodyError,
				error:
					`Computer lease ${prior.leaseId} is ${failure.leaseStatus}, and ${attempts} automatic replacement lease(s) for this task also failed. ` +
					`This is a workstation lease problem, not a missing credential. The last message from the body was: ${failure.bodyError ?? "none"}`,
			};
		}
		context.deadline.check();
		const generation = `computer-${crypto.randomUUID()}`;
		// Clear the current call's confirmed proof before changing the selection or
		// issuing any replacement provision. A reset here is deliberately fenced.
		context.confirmed = undefined;
		if (context.intent)
			context.intent = await replaceComputerAcquisition(
				this.store,
				context.intent,
				generation,
			);
		context.deadline.check();
		await this.retainPriorEnvironment(prior, failure.leaseStatus);
		context.deadline.check();
		context.generation = generation;
		await this.store.put(`${this.key}:generation`, generation);
		context.deadline.check();
		await this.store.put(recoveryKey, attempts + 1);
		context.retained ??= {
			leaseId: prior.leaseId,
			leaseStatus: failure.leaseStatus,
		};
		return undefined;
	}
	private async acquire(
		preparation: ComputerEnvironment["preparation"],
		context: OpenContext,
	): Promise<unknown> {
		let preparedStartSha: string | undefined;
		let environment = await this.store.get<ComputerEnvironment>(this.key);
		if (environment && environment.preparation !== preparation) {
			return {
				ok: false,
				error:
					"This task already has a computer. Use its shell to prepare additional files or repositories; opening another environment would change the filesystem.",
			};
		}
		await this.assertOpenScope(context);
		if (!environment) {
			const receipt = await this.actions.open(
				preparation,
				context.generation!,
				context.intent?.work ?? null,
				(value) => this.confirmOpen(context, preparation, value),
			);
			await this.assertOpenScope(context);
			if (!context.confirmed)
				await this.confirmOpen(context, preparation, receipt);
			if (!context.confirmed) return receipt;
			environment = context.confirmed;
		} else if (!context.confirmed) {
			await withAcquisitionLock(this.store, this.key, async () => {
				await this.assertOpenScope(context);
				if (context.intent)
					await confirmComputerAcquisition(
						this.store,
						context.intent,
						environment!,
					);
				context.deadline.check();
				context.confirmed = environment;
				// A selected lease can outlive its container. An explicit open must
				// observe current readiness, even for a recently ready selection.
				// Clear the cache first so a failed refresh cannot leave it usable.
				if (environment!.ready) {
					environment = { ...environment!, ready: false };
					await this.store.put(this.key, environment);
					context.deadline.check();
				}
			});
		}
		if (!environment.ready) {
			let status = record(
				context.initialStatus ??
					(await this.actions.status(
						{ ...environment },
						context.deadline.remaining(),
						false,
					)),
			);
			delete context.initialStatus;
			await this.assertOpenScope(context);
			if (context.refreshNative && context.work) {
				const lease = record(status.workstationLease);
				if (lease.workItemId !== context.work.workItemId) {
					return {
						ok: false,
						ready: false,
						error: "Selected Computer lease is not owned by this Work Item",
					};
				}
				if (lease.attemptId !== context.work.attemptId) {
					return {
						ok: false,
						ready: false,
						dependency: "computer_attempt_ownership",
						error:
							"Selected Computer lease has no confirmed Attempt authority for this continuation",
						instruction:
							"Retain the existing lease and acquisition. Reconcile its original Work Attempt before continuing; this call will not rebind or replace it.",
					};
				}
			}
			const reportedLease = record(status.workstationLease).id;
			const fiber = record(status.provisioningFiber);
			if (
				reportedLease === environment.leaseId &&
				["completed", "error", "aborted"].includes(String(fiber.status)) &&
				status.ready !== true &&
				!(
					record(status.readiness).toolsReady === true &&
					(preparation === "shell" ||
						record(status.readiness).repoReady === true)
				)
			) {
				const missingRepository =
					fiber.status === "completed" &&
					record(status.readiness).toolsReady === true &&
					preparation === "repository" &&
					record(status.repoSync).configured === false &&
					record(status.repoSync).status === "not_configured";
				return {
					ok: false,
					ready: false,
					dependency: missingRepository
						? "repository_not_configured"
						: "computer_provisioning_ended",
					error: missingRepository
						? "No repository is configured for this Computer"
						: "Computer provisioning ended without confirmed readiness",
					lastObservation: workstationPreparationObservation({
						leaseId: environment.leaseId,
						source: "persisted_status",
						receipt: status,
						fiber: {
							fiberId: String(fiber.fiberId),
							status: String(fiber.status),
						},
					}),
					instruction: missingRepository
						? "No repository is connected for this tedi, so repository work cannot start. Tell the person in plain words, opening with `Blocked (missing_repository): no repository is connected for this worker yet.` The existing lease is retained; reopening cannot supply missing configuration."
						: "Inspect the retained provisioning failure and resolve its dependency before continuing this acquisition. The existing lease is retained; this call will not replace it.",
				};
			}
			if (
				(reportedLease === undefined ||
					reportedLease === environment.leaseId) &&
				(context.lastObservation?.leaseId !== environment.leaseId ||
					context.lastObservation.source !== "native_refresh")
			) {
				context.lastObservation = workstationPreparationObservation({
					leaseId: environment.leaseId,
					source: "persisted_status",
					receipt: status,
				});
			}
			// Work with a copy so a late result cannot mutate an object retained by a store.
			environment = { ...environment };
			let repoSync = record(status.repoSync);
			let credentials = safeGitHubCredentialStatus(status.credentials);
			if (
				context.refreshNative &&
				preparation === "repository" &&
				repoSync.status === "failed" &&
				repoSync.executionState === "terminal" &&
				!record(credentials?.probe).status
			) {
				if (!environment.revalidationId) {
					environment.revalidationId = `${context.generation}:${crypto.randomUUID()}`;
					await withAcquisitionLock(this.store, this.key, async () => {
						await this.assertOpenScope(context);
						await this.store.put(this.key, { ...environment });
					});
				}
				status = record(
					await this.actions.status(
						{ ...environment },
						context.deadline.remaining(),
						true,
					),
				);
				await this.assertOpenScope(context);
				if (status.ok === true && status.ready === false) return status;
				repoSync = record(status.repoSync);
				credentials = safeGitHubCredentialStatus(status.credentials);
			}
			// A completed, failed clone is not a cold start. Keep this lease so
			// repeated opens cannot retry an external failure (such as GitHub 429)
			// by allocating new containers. Historical bootstrap text alone is not
			// evidence of failure, and shell-only work does not require a repo.
			if (
				preparation === "repository" &&
				!DEAD_LEASE_STATUSES.has(
					String(record(status.workstationLease).status ?? ""),
				) &&
				repoSync.status === "failed" &&
				repoSync.executionState === "terminal"
			) {
				await this.store.put(
					`${this.key}:repositoryFailed`,
					environment.leaseId,
				);
				return {
					ok: false,
					ready: false,
					environment: "linux",
					leaseId: environment.leaseId,
					...(credentials ? { credentials } : {}),
					repoSync,
					error:
						typeof repoSync.error === "string" && repoSync.error
							? repoSync.error
							: "Repository preparation failed after its clone execution finished.",
					instruction: REPOSITORY_FAILED_INSTRUCTION,
				};
			}
			// Classified BEFORE the envelope check: a dead lease very often reports
			// `ok: false`, and refusing to look at it there is what made a blocked
			// lease unrecoverable in the first place.
			const failure = failedLeaseFromStatus(status, leaseWaitedMs(environment));
			if (failure) {
				if (context.replay)
					return {
						ok: false,
						ready: false,
						leaseId: environment.leaseId,
						error: `Acquired Computer lease is ${failure.leaseStatus}; this call will not replace its confirmed acquisition`,
						bodyError: failure.bodyError,
					};
				const refusal = await withAcquisitionLock(
					this.store,
					this.key,
					async () => {
						await this.assertOpenScope(context);
						const refused = await this.prepareReplacement(
							environment!,
							failure,
							context,
						);
						if (refused) return refused;
						return undefined;
					},
				);
				return refusal ?? this.acquire(preparation, context);
			}
			if (status.ok === false) return status;
			if (context.refreshNative) {
				if (!environment.revalidationId) {
					environment.revalidationId = `${context.generation}:${crypto.randomUUID()}`;
					await withAcquisitionLock(this.store, this.key, async () => {
						await this.assertOpenScope(context);
						await this.store.put(this.key, { ...environment });
					});
				}
				const prior = record(status.readiness ?? status.bootstrap);
				const previouslyReady =
					environment.preparation === "shell"
						? prior.toolsReady === true || status.ready === true
						: prior.toolsReady === true && prior.repoReady === true;
				if (
					previouslyReady &&
					environment.revalidationStartedAt === undefined
				) {
					// An old lease is not an old cold start. Persist one fresh grace
					// window before activation, retaining it across timeout/reopen.
					environment.revalidationStartedAt = Date.now();
					await withAcquisitionLock(this.store, this.key, async () => {
						await this.assertOpenScope(context);
						await this.store.put(this.key, { ...environment });
					});
				}
				// Passive status above preserves terminal-lease classification even
				// when /wake is forbidden for an inactive participant. Its ready bit
				// is not native evidence: an eligible existing lease must reconcile.
				status = record(
					await this.actions.status(
						{ ...environment },
						context.deadline.remaining(),
						true,
					),
				);
				await this.assertOpenScope(context);
				const observation = record(status.lastObservation);
				if (
					observation.leaseId === environment.leaseId &&
					observation.refreshId === environment.revalidationId
				) {
					context.lastObservation = workstationPreparationObservation({
						leaseId: environment.leaseId,
						refreshId: environment.revalidationId,
						source: "native_refresh",
						receipt: observation,
						fiber: record(observation.provisioningFiber) as {
							fiberId: string;
							status: string;
						},
					});
				}
				if (status.ok === false) {
					await this.forgetFailedRevalidation(environment);
					return status;
				}
				repoSync = record(status.repoSync);
			}
			const readiness = record(status.readiness ?? status.bootstrap);
			environment.ready =
				preparation === "shell"
					? readiness.toolsReady === true || status.ready === true
					: readiness.repoReady === true && readiness.toolsReady === true;
			if (context.refreshNative && environment.ready) {
				delete environment.revalidationStartedAt;
				delete environment.revalidationId;
			}
			const startSha = record(repoSync.treePreflight).startSha;
			if (typeof startSha === "string" && /^[0-9a-f]{40}$/.test(startSha))
				preparedStartSha = startSha;
			const workdir = record(status.repoSync).workdir;
			if (preparation === "repository" && typeof workdir === "string")
				environment.cwd = workdir;
			environment.checkedAt = Date.now();
			const updated = environment;
			await withAcquisitionLock(this.store, this.key, async () => {
				await this.assertOpenScope(context);
				await this.store.put(this.key, updated);
				context.deadline.check();
				if (updated.ready) {
					await this.store.delete(`${this.key}:recoveries`);
					await this.store.delete(`${this.key}:repositoryFailed`);
				}
			});
			// A body that came up clears the replacement budget, so a long task that
			// later meets an unrelated failure is not refused on a count it earned
			// hours earlier.
		}
		return {
			ok: true,
			ready: environment.ready,
			environment: "linux",
			...(environment.ready || preparation === "shell"
				? { cwd: environment.cwd }
				: { instruction: REPOSITORY_STARTING_INSTRUCTION }),
			...(environment.ready && preparation === "repository"
				? {
						...(preparedStartSha ? { preparedStartSha } : {}),
						instruction:
							"Repository readiness covers the configured checkout, not complete Git history; initial clones are shallow. Before coding for publication, inspect preparedStartSha (or read git config --get tedix.preparedStartSha): governed pushes must descend from that recorded start. Within existing task authority, fetch bounded history from origin if needed to verify the exact task base and required ancestry. Report an incompatible task base or denied remote access; do not change preparation metadata, substitute another base, or retry denied access.",
					}
				: {}),
			...(!environment.ready
				? {
						message:
							"Computer is starting. Your next file or exec call will check readiness automatically.",
					}
				: {}),
		};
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

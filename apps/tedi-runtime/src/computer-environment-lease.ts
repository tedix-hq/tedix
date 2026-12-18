import {
	record,
	safeGitHubCredentialStatus,
	DEAD_LEASE_STATUSES,
	leaseWaitedMs,
	failedLeaseFromStatus,
} from "./computer-environment-receipts";
import { workstationPreparationObservation } from "./workstation-provisioning-attempt";
import {
	AcquisitionDeadline,
	REPOSITORY_STARTING_INSTRUCTION,
	confirmComputerAcquisition,
	replaceComputerAcquisition,
	withAcquisitionLock,
	type ComputerAcquisition,
} from "./computer-acquisition";
import type {
	AcquisitionWorkAuthority,
	ComputerEnvironmentStore,
	ComputerEnvironment,
	ComputerEnvironmentActions,
} from "./computer-environment-types";

export interface OpenContext {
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

/**
 * How many replacement leases one task may open automatically.
 *
 * Two, because the observed failure replayed forever while one fresh lease was
 * always enough, and a body failing for a genuinely environmental reason must
 * stop rather than churn containers on every turn.
 */
const MAX_AUTOMATIC_LEASE_RECOVERIES = 2;

const SHELL_CWD = "/home/tedi/workstation";

const REPOSITORY_FAILED_INSTRUCTION =
	"Repository preparation failed. This computer is retained and its shell still works: call open_computer({ repository: false }) to keep using it without the checkout, or call open_computer({ repository: true }) again to retry the checkout.";
export class ComputerLeasePreparation {
	constructor(
		private readonly store: ComputerEnvironmentStore,
		private readonly key: string,
		private readonly actions: Pick<
			ComputerEnvironmentActions,
			"open" | "status"
		>,
	) {}

	/**
	 * A terminally failed checkout must not strand its lease: the body and its
	 * tools still work. Reselect the same lease as a shell so exec and file tools
	 * run in the workspace without the checkout.
	 */
	async useFailedCheckoutAsShell(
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
	async acquire(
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
				const { leaseId } = environment;
				await withAcquisitionLock(this.store, this.key, async () => {
					await this.assertOpenScope(context);
					await this.store.put(`${this.key}:repositoryFailed`, leaseId);
				});
				return {
					ok: false,
					ready: false,
					environment: "linux",
					leaseId,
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
}

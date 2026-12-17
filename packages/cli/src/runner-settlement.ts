import { existsSync } from "node:fs";
import { join } from "node:path";
import type { WorkAttemptCloseoutResultSchema } from "@tedix/api-contract/schemas/work-item-record";
import type * as z from "zod";
import { recordDispatcherCompletion } from "./dispatcher-health-record";
import { CliReadError } from "./hooks/hook-io";
import { laneChildEnv } from "./lane-child-env";
import { laneCredentialRenewal } from "./lane-credential-renewal";
import { isPushConflict } from "./lane-landing";
import { laneDeferralAt } from "./lane-receipt-schema";
import {
	boundedTelemetryTools,
	type Receipt,
	receiptCostMicros,
} from "./lane-receipts";
import { isSettlementOutcome } from "./lane-retry-state";
import {
	LaneResultRefusedError,
	LaneResultRevisionError,
} from "./lane-result-proof";
import { recordRouteResult } from "./lane-route-health";
import { laneCommitChanges } from "./lane-git";
import { recordUnlandedCommits } from "./lane-retained-checkout";
import { isMissingAgentSession } from "./lease-renewer";
import { transientReadFailure } from "./read-retry";
import { leaseWritesStopped } from "./runner-leases";
import { completeWork } from "./runner-settlement-completion";
import {
	recoverLandedCommits,
	settlementEvidence,
	verifyPendingCommitProof,
} from "./runner-settlement-evidence";
import {
	ownerUpdateRefusal,
	type SettlementHost,
	settlementKey,
	settlementNote,
	settlementOutcome,
} from "./runner-settlement-helpers";

/** Subject of the Interaction an owner comment opens for the live run. */
const OWNER_UPDATE_SUBJECT = "Acknowledge the owner update before closeout";

/** Push refusals caused only by a lapsed lane credential or ended Attempt. */
const LAPSED_CREDENTIAL =
	/run has ended|credential (?:expired|has not been renewed)|lane credential was no longer live/i;

export function lapsedCredentialRefusal(refusal: string | undefined) {
	return (
		!!refusal?.startsWith("Push refused:") && LAPSED_CREDENTIAL.test(refusal)
	);
}

const LAPSED_CREDENTIAL_BLOCKER =
	"Blocked on an expired lane credential. The push could not be authorized. The next Attempt can push the retained commits with a fresh session.";

export class RunnerSettlement {
	constructor(private readonly host: SettlementHost) {}

	/** Lane credential renewals for runs whose push is still queued, by Attempt. */
	private readonly queuedPushCredentials = new Map<
		string,
		{ receipt: Receipt; renewal: ReturnType<typeof laneCredentialRenewal> }
	>();

	/**
	 * The turn renewed the lane's isolated credential; once it ends, only this
	 * keeps the queued push able to pass Work authorization after its gates.
	 */
	private queuedPushCredential(receipt: Receipt) {
		const { attemptId, session } = receipt;
		if (!attemptId || !session) return;
		const storeDir = join(
			this.host.directory,
			"runs",
			`${receipt.itemId}-${receipt.version}`,
			`${attemptId}-agent`,
		);
		if (!existsSync(storeDir)) return;
		const scope = this.host.options.scope;
		let entry = this.queuedPushCredentials.get(attemptId);
		if (!entry) {
			const renewing: { receipt: Receipt } = { receipt };
			entry = Object.assign(renewing, {
				renewal: laneCredentialRenewal(
					() =>
						this.host.deps.writeLaneCredential({
							workspace: scope[scope.indexOf("--workspace") + 1]!,
							organization: scope[scope.indexOf("--organization") + 1]!,
							sessionKey: session,
							principalKey: receipt.executorKey,
							storeDir,
						}),
					() => !leaseWritesStopped(renewing.receipt),
					(error) =>
						this.host.log(
							"landing-credential-renewal-failed",
							receipt.itemId,
							String(error),
						),
				),
			});
			this.queuedPushCredentials.set(attemptId, entry);
		}
		entry.receipt = receipt;
		return { storeDir, renewal: entry.renewal };
	}

	private async queueRetainedPush(
		receipt: Receipt,
		path: string,
		repo: string,
		session: string,
		interruptedTicket?: string,
	) {
		if (!(await this.host.deps.canPushRetained(repo, receipt.itemId, session)))
			return;
		await this.host.leases.renewRun(receipt);
		await this.host.proof.checkResultFence(receipt);
		const credential = this.queuedPushCredential(receipt);
		await credential?.renewal.ensure();
		if (leaseWritesStopped(receipt)) return;
		const scope = this.host.options.scope;
		const refusal = await this.host.deps.pushRetained(repo, {
			...laneChildEnv(this.host.ownerEnv),
			TEDIX_WORK_ID: receipt.itemId,
			TEDIX_AGENT_SESSION: session,
			TEDIX_EXTERNAL_AGENT: receipt.executorKey,
			TEDIX_WORKSPACE: scope[scope.indexOf("--workspace") + 1],
			TEDIX_ORGANIZATION: scope[scope.indexOf("--organization") + 1],
			TEDIX_LANE_AGENT_STORE: credential?.storeDir,
		});
		const push = await this.host.deps.inspectPush(
			repo,
			receipt.itemId,
			session,
		);
		const replacement = push?.id === interruptedTicket ? undefined : push;
		receipt.missingResultPush = "attempted";
		receipt.missingResultPushRefusal =
			refusal ??
			(!replacement
				? "The runner's push did not register a ticket."
				: undefined);
		this.host.save(path, receipt);
		return replacement;
	}

	/** Retry delivery on the next settlement pass with the same Attempt key. */
	private async postCredentialBlocker(
		receipt: Receipt,
		path: string,
		body: string,
	) {
		if (receipt.credentialBlockerPosted) return;
		try {
			await this.host.call([
				"work",
				"comment",
				receipt.itemId,
				"--body",
				body,
				"--idempotency-key",
				`credential-blocker:${receipt.attemptId}`,
			]);
			receipt.credentialBlockerPosted = true;
			this.host.save(path, receipt);
		} catch (error) {
			this.host.log(
				"credential-blocker-deferred",
				receipt.itemId,
				String(error),
			);
			this.host.save(path, receipt);
		}
	}

	/** Queues the retained push; `false` means it was deferred to a later pass. */
	private async requeuePush(
		receipt: Receipt,
		path: string,
		repo: string,
		session: string,
		push: Awaited<ReturnType<SettlementHost["deps"]["inspectPush"]>>,
	) {
		try {
			this.host.save(path, receipt);
			const replacement = await this.queueRetainedPush(
				receipt,
				path,
				repo,
				session,
				push?.id,
			);
			return replacement || receipt.missingResultPushRefusal
				? replacement
				: push;
		} catch (error) {
			if (
				error instanceof LaneResultRevisionError ||
				error instanceof LaneResultRefusedError
			)
				throw error;
			this.host.log("landing-deferred", receipt.itemId, String(error));
			this.host.save(path, receipt);
			return false;
		}
	}

	private recordRouteResult(receipt: Receipt) {
		const now = Date.now();
		receipt.routeHealthAt ??= now;
		try {
			recordRouteResult(this.host.directory, receipt, now);
		} catch (error) {
			this.host.log("route-health-write-failed", receipt.itemId, String(error));
		}
	}

	settle(receipt: Receipt) {
		if (!receipt.attemptId) return this.settleOnce(receipt);
		this.host.leases.stopBridge(receipt.attemptId);
		const key = settlementKey(receipt);
		const pending = this.host.settlements.get(key);
		if (pending) return pending;
		const settlement = this.settleOnce(receipt).finally(() => {
			this.host.settlements.delete(key);
		});
		this.host.settlements.set(key, settlement);
		return settlement;
	}

	private async settleOnce(receipt: Receipt) {
		const lease = { stop: () => {} };
		try {
			await this.settleRun(receipt, lease);
		} catch (error) {
			if (error instanceof LaneResultRefusedError) {
				lease.stop();
				const declared = receipt.laneResult?.outcome ?? receipt.outcome;
				receipt.outcome = "failed";
				receipt.failure = {
					category: "runner_error",
					source: "runner",
					step: "settlement_refused",
				};
				receipt.note =
					`Tedix refused this run's ${declared} result (${error.message}). The Attempt settles failed. ${receipt.note ?? ""}`.slice(
						0,
						1800,
					);
				this.host.log("settlement-refused", receipt.itemId, error.message);
				delete receipt.laneResult;
				delete receipt.pendingCommitProof;
				delete receipt.missingResultPush;
				await this.settleRun(receipt, lease);
				return;
			}
			if (!(error instanceof LaneResultRevisionError)) throw error;
			lease.stop();
			receipt.outcome = "failed";
			receipt.failure = {
				category: "runner_error",
				source: "runner",
				step: "settlement_revision",
			};
			receipt.transportInterrupted = true;
			receipt.settlementRevisionConflict = true;
			receipt.note = `${error.message}. Checkout and original result log retained. ${receipt.note ?? ""}`;
			delete receipt.laneResult;
			delete receipt.pendingCommitProof;
			delete receipt.missingResultPush;
			await this.settleRun(receipt, lease);
		} finally {
			lease.stop();
			if (receipt.leaseRejected) await this.host.leases.releaseExpired(receipt);
		}
	}

	private async settleRun(receipt: Receipt, lease: { stop: () => void }) {
		if (leaseWritesStopped(receipt)) return;
		if (await this.host.deps.darkWake()) {
			this.host.log("settlement-deferred", receipt.itemId, "macOS dark wake");
			return;
		}
		const path = join(
			this.host.directory,
			`${receipt.itemId}-${receipt.version}.json`,
		);
		if (
			receipt.pendingCommitProof === undefined &&
			!isSettlementOutcome(receipt.outcome)
		) {
			this.host.log(
				"settlement-missing-outcome",
				receipt.itemId,
				"Settlement skipped: receipt has no terminal outcome; resume or reconciliation required",
			);
			return;
		}
		receipt.settlementRetries = (receipt.settlementRetries ?? 0) + 1;
		// Revisit before the five-minute Attempt lease can lapse between retries.
		receipt.recheckAt =
			Date.now() + (receipt.settlementRetries === 1 ? 60_000 : 2 * 60_000);
		const { repo, session } = receipt;
		let push: Awaited<ReturnType<SettlementHost["deps"]["inspectPush"]>>;
		if (
			receipt.attemptId &&
			repo &&
			session &&
			!receipt.repoFree &&
			!receipt.localBranchArtifact &&
			!receipt.settlementRevisionConflict &&
			(receipt.outcome === "failed" || receipt.outcome === "succeeded")
		) {
			push = await this.host.deps.inspectPush(repo, receipt.itemId, session);
			const remaining =
				receipt.laneResult?.outcome === "incomplete"
					? receipt.laneResult.remaining
					: undefined;
			const stoppedFollower =
				receipt.outcome === "failed" &&
				(!receipt.laneResult || remaining !== undefined) &&
				!remaining?.trimStart().startsWith("Push refused:") &&
				(remaining ?? receipt.note ?? "").includes(
					'script "push" was terminated by signal SIGTERM',
				);
			if (stoppedFollower) {
				// A dead follower reports the shell's exit, not the queue's verdict.
				delete receipt.laneResult;
				receipt.note =
					"The foreground push stopped before reporting its result.";
				receipt.missingResultPush ??= "pending";
			}
			const interruptedPush =
				push?.state === "interrupted" &&
				!push.refusal?.startsWith("Push refused:") &&
				!remaining?.trimStart().startsWith("Push refused:");
			if (interruptedPush && !receipt.laneResult)
				receipt.missingResultPush ??= "pending";
			if (
				(!push || interruptedPush) &&
				receipt.missingResultPush === "pending"
			) {
				const queued = await this.requeuePush(
					receipt,
					path,
					repo,
					session,
					push,
				);
				if (queued === false) return;
				push = queued;
			}
			// A push refused only because the lane credential lapsed (the turn
			// ended, or renewal stalled under load) still holds a valid change.
			// Requeue it once with a renewed credential after checking the
			// Attempt is live; a second refusal settles as a typed blocker.
			if (
				push?.state !== "pending" &&
				lapsedCredentialRefusal(push?.refusal) &&
				!receipt.credentialPushRetried
			) {
				receipt.credentialPushRetried = true;
				this.host.log(
					"landing-credential-retry",
					receipt.itemId,
					push!.refusal!,
				);
				receipt.missingResultPush = "pending";
				delete receipt.missingResultPushRefusal;
				const queued = await this.requeuePush(
					receipt,
					path,
					repo,
					session,
					push,
				);
				if (queued === false) return;
				push = queued;
			}
		}
		if (push?.state === "pending") {
			// The hook checks the live Attempt again after the gates. Keep this
			// receipt in settling and the checkout intact until the worker exits.
			if (receipt.waitingForLanding !== push.id)
				this.host.log(
					"waiting-for-landing",
					receipt.itemId,
					`Push ticket ${push.id}`,
				);
			receipt.waitingForLanding = push.id;
			receipt.recheckAt = Date.now() + 60_000;
			this.host.save(path, receipt);
			void this.queuedPushCredential(receipt)?.renewal.tick();
			try {
				await this.host.leases.renewRun(receipt);
			} catch (error) {
				if (!receipt.leaseRejected)
					this.host.log(
						"landing-heartbeat-deferred",
						receipt.itemId,
						String(error),
					);
			}
			return;
		}
		delete receipt.waitingForLanding;
		if (receipt.attemptId) this.queuedPushCredentials.delete(receipt.attemptId);
		// A ticket already owns this delivery, even if its follower left no result.
		if (push || receipt.missingResultPush === "attempted")
			await this.host.recordUnpushedCommits(receipt);
		if (receipt.missingResultPush === "pending")
			delete receipt.missingResultPush;
		const pushRefusal = push ? push.refusal : receipt.missingResultPushRefusal;
		if (pushRefusal) {
			receipt.missingResultPushRefusal = pushRefusal;
			receipt.outcome = "failed";
		}
		if (
			receipt.pendingCommitProof !== undefined &&
			!(await verifyPendingCommitProof(this.host, receipt, path, lease))
		)
			return;

		// The lane's own verdict decides the Attempt outcome: a result that
		// reports the accepted outcome unconfirmed settles landed_unverified,
		// never succeeded, so Attempt state cannot read as a pass.
		if (
			receipt.outcome === "succeeded" &&
			receipt.laneResult?.outcome === "landed_unverified"
		)
			receipt.outcome = "landed_unverified";

		if (receipt.limitState?.reason) {
			receipt.outcome = receipt.commits?.length
				? "landed_unverified"
				: "failed";
			receipt.note = receipt.limitState.reason;
			receipt.failure = {
				category: receipt.limitState.reason.includes("wall time")
					? "timeout"
					: "agent_gave_up",
				step: "attempt_limit",
				source: receipt.limitState.reason.includes("wall time")
					? "runner"
					: "agent",
			};
		}
		if (
			["failed", "cancelled"].includes(receipt.outcome ?? "") &&
			!receipt.settlementRevisionConflict &&
			receipt.laneResult?.outcome !== "blocked" &&
			!receipt.repoFree
		) {
			if (!(await recoverLandedCommits(this.host, receipt, path, lease)))
				return;
		}
		// Reconcile any push and landed proof before handing the checkout to a
		// fresh Attempt. A dead process without a result is an interruption.
		if (
			receipt.outcome === "failed" &&
			receipt.failure?.step === "process_recovery" &&
			receipt.admissionState === "admitted" &&
			!receipt.laneResult &&
			!receipt.held &&
			!receipt.approvalWait &&
			!receipt.t3Turn?.stopRequested &&
			!pushRefusal &&
			repo &&
			existsSync(repo)
		) {
			receipt.outcome = "expired";
			receipt.transportInterrupted = true;
			delete receipt.failure;
			receipt.note =
				`Agent process stopped before reporting a result. The next Attempt can continue in the retained checkout. ${receipt.note ?? ""}`.trim();
		}
		if (receipt.outcome === "failed" && lapsedCredentialRefusal(pushRefusal)) {
			// The change is intact; only authorization lapsed. Settle the Attempt
			// expired, not failed, so a fresh admitted session can push it.
			receipt.outcome = "expired";
			receipt.failure = {
				category: "credential_expired",
				step: "push",
				source: "tedix",
				detail: LAPSED_CREDENTIAL_BLOCKER,
			};
			this.host.log("credential-expired", receipt.itemId, pushRefusal!);
		}
		if (
			receipt.attemptId &&
			(receipt.outcome === "expired" ||
				(receipt.outcome === "failed" && !pushRefusal)) &&
			(receipt.failure?.category === "credential_expired" ||
				receipt.failure?.category === "provider_auth")
		) {
			receipt.outcome = "expired";
			receipt.note =
				receipt.failure.step === "push"
					? LAPSED_CREDENTIAL_BLOCKER
					: receipt.failure.category === "provider_auth"
						? "Blocked on provider authentication. The provider rejected sign-in. Retry after access is restored."
						: "Blocked on an expired credential. Retry with a fresh session.";
			await this.postCredentialBlocker(receipt, path, receipt.note);
			if (!receipt.credentialBlockerPosted) return;
		}
		if (receipt.outcome === "failed") {
			if (pushRefusal) {
				receipt.note = `${pushRefusal} ${receipt.note ?? ""}`.slice(0, 1800);
				receipt.failure = {
					category: pushRefusal.startsWith(
						"Push refused: this change conflicts",
					)
						? "push_conflict"
						: "runner_error",
					step: "push",
					source: "runner",
					detail: pushRefusal,
				};
			}
			if (
				!receipt.repoFree &&
				!receipt.localBranchArtifact &&
				isPushConflict(receipt.laneResult)
			)
				receipt.failure ??= {
					category: "push_conflict",
					step: "push",
					source: "runner",
				};
			if (receipt.resultFormatError && !receipt.laneResult)
				receipt.failure ??= {
					category: "verifier_protocol",
					step: "result_validation",
					source: "runner",
				};
			receipt.failure ??= {
				category: receipt.providerRecovery
					? "provider_stall"
					: receipt.transportInterrupted
						? "transport_interrupted"
						: "agent_gave_up",
				step: "agent_result",
				source:
					receipt.providerRecovery || receipt.transportInterrupted
						? "runner"
						: "agent",
			};
		}
		const failureClass =
			receipt.outcome === "expired" ||
			(receipt.outcome === "failed" &&
				(receipt.routing?.capacityRefused ||
					receipt.failure?.source !== "agent"))
				? "environment"
				: receipt.outcome === "failed"
					? "task"
					: undefined;
		// Share the local failure before remote settlement makes the retry
		// visible to the other runners. Success must be confirmed first.
		if (failureClass === "environment") this.recordRouteResult(receipt);
		const unlanded = recordUnlandedCommits(receipt);
		const settlement = settlementEvidence(receipt);
		const complete =
			receipt.outcome === "succeeded" &&
			(receipt.laneResult?.outcome === "completed" ||
				receipt.laneResult?.outcome === "already_satisfied")
				? {
						expectedWorkItemVersion:
							receipt.settlementWorkVersion ?? receipt.version,
					}
				: undefined;
		this.host.save(path, receipt);
		const statsRepo =
			receipt.repo && existsSync(receipt.repo)
				? receipt.repo
				: (receipt.sourceRepo ?? this.host.options.repo);
		const runnerChanges = statsRepo
			? await laneCommitChanges(statsRepo, receipt.commits ?? [])
			: null;
		if (await this.host.deps.darkWake()) {
			this.host.log("settlement-deferred", receipt.itemId, "macOS dark wake");
			return;
		}
		// A renewal already waiting is sent before the settlement; none follows it.
		lease.stop();
		if (leaseWritesStopped(receipt)) return;
		if (!isSettlementOutcome(receipt.outcome)) {
			this.host.log(
				"settlement-missing-outcome",
				receipt.itemId,
				"Settlement skipped: receipt has no terminal outcome; resume or reconciliation required",
			);
			this.host.save(path, receipt);
			return;
		}
		// Attempt settlement and Work completion hold separate authority: an
		// owner-only Work refuses the closeout claim, but the Attempt's real
		// outcome still settles. A refused closeout is retried once without it;
		// the dedicated completion path keeps the owner review guarded.
		let sentComplete = complete;
		let settled = false;
		const runnerCostMicros = receiptCostMicros(receipt);
		const note = settlementNote(receipt);
		const outcome = settlementOutcome(receipt);
		const settleArgs = () => [
			"work",
			"settle",
			receipt.itemId,
			"--outcome",
			outcome,
			"--note",
			`Result:\n${unlanded}${note}`.slice(0, 2000),
			"--input",
			JSON.stringify({
				...(settlement ? { settlement } : {}),
				...(sentComplete ? { complete: sentComplete } : {}),
				metadata: {
					dispatchVersion: receipt.version,
					...(failureClass ? { failureClass } : {}),
					...(receipt.failure
						? {
								failureCategory: receipt.failure.category,
								failureStep: receipt.failure.step,
								failureSource: receipt.failure.source,
								...(receipt.failure.detail
									? { failureDetail: receipt.failure.detail }
									: {}),
							}
						: {}),
					routing: receipt.routing ?? null,
					session: receipt.session,
					usage:
						receipt.telemetry?.usage ?? receipt.runnerSample?.usage ?? null,
					...(receipt.pricing
						? { runnerCostBasis: receipt.pricing.basis }
						: {}),
					...(receipt.planUsageAtStart
						? { runnerPlanUsageAtStart: receipt.planUsageAtStart }
						: {}),
					...(receipt.subscriptionUsage
						? { runnerSubscription: receipt.subscriptionUsage }
						: {}),
					...(runnerCostMicros === undefined ? {} : { runnerCostMicros }),
					runnerTelemetry: receipt.telemetry
						? {
								...receipt.telemetry,
								brief: "",
								finalMessage: "",
								corrections: [],
								tools: boundedTelemetryTools(receipt.telemetry.tools),
								shas: [],
								workItems: [],
							}
						: null,
					runnerChanges,
					// No spawned child means the run ended before the agent
					// turn; the marker keeps it out of the execution hold.
					...(["failed", "expired", "cancelled"].includes(
						receipt.outcome ?? "",
					) && receipt.pid === undefined
						? { agentTurnStarted: false }
						: {}),
					...(receipt.laneResult ? { laneResult: receipt.laneResult } : {}),
					...(receipt.approvalWait
						? { approvalWait: receipt.approvalWait }
						: {}),
					...(receipt.recoveredCommits?.length
						? { recoveredCommits: receipt.recoveredCommits }
						: {}),
				},
			}),
		];
		try {
			let result: z.infer<typeof WorkAttemptCloseoutResultSchema> | undefined;
			const closeout = () =>
				this.host.call<z.infer<typeof WorkAttemptCloseoutResultSchema>>(
					settleArgs(),
					receipt.session,
					receipt.executorKey,
				);
			// An owner comment that lands after the agent's last turn holds
			// closeout with nobody left to answer it; on 9-10 Dec five Work
			// Items retried like this every few minutes. Record it once as
			// received but unread, then close out; a second refusal settles failed.
			const settleOnce = async () => {
				try {
					return await closeout();
				} catch (error) {
					if (!ownerUpdateRefusal(error)) throw error;
					await this.acknowledgeLateOwnerUpdates(receipt);
					return await closeout();
				}
			};
			try {
				result = await settleOnce();
			} catch (error) {
				if (
					sentComplete &&
					error instanceof CliReadError &&
					(error.status === 409 || error.code === "CONFLICT")
				) {
					const work = await this.host.proof.checkResultFence(receipt);
					if (work.version === sentComplete.expectedWorkItemVersion)
						throw error;
					sentComplete = { expectedWorkItemVersion: work.version };
					result = await settleOnce();
				} else {
					if (
						!sentComplete ||
						!(error instanceof CliReadError) ||
						!(
							error.status === 403 ||
							error.code === "FORBIDDEN" ||
							/\bFORBIDDEN:/.test(error.message)
						)
					)
						throw error;
					sentComplete = undefined;
					this.host.log(
						"closeout-refused",
						receipt.itemId,
						String(error).slice(0, 300),
					);
					result = await settleOnce();
				}
			}
			settled = true;
			// A refused verdict can settle as a failed Attempt while leaving
			// the Check open. Keep the receipt retryable at the same revision.
			if (
				receipt.laneResult?.outcome === "review_verdict" &&
				result?.attempt?.outcome === "failed"
			) {
				receipt.outcome = "failed";
				receipt.note = result.attempt.summary ?? note;
			}
			if (
				receipt.outcome === "succeeded" ||
				receipt.outcome === "landed_unverified"
			)
				this.recordRouteResult(receipt);
			const work = result?.workItem;
			const handedInForReview =
				work?.id === receipt.itemId &&
				work.disposition === "accepted" &&
				!!work.handedInAt;
			const terminalCheck =
				receipt.laneResult?.outcome === "review_verdict" &&
				work?.id === receipt.itemId &&
				work.disposition === "completed";
			if ((sentComplete && !handedInForReview) || terminalCheck) {
				if (
					work?.id !== receipt.itemId ||
					work.disposition !== "completed" ||
					!work.completedAt
				)
					throw new Error(
						"Closeout returned no completed Work. Read back the Attempt before retrying.",
					);
				recordDispatcherCompletion(
					this.host.directory,
					receipt.itemId,
					work.completedAt,
				);
				this.host.log("completed", receipt.itemId, "Work completion confirmed");
			}
			if (handedInForReview)
				this.host.log("handed-in", receipt.itemId, "Waiting for Work review");
			if (sentComplete || handedInForReview || terminalCheck) {
				receipt.completionPending = false;
				delete receipt.completionError;
			}

			receipt.phase =
				receipt.outcome !== "landed_unverified" &&
				(["failed", "expired"].includes(receipt.outcome ?? "") ||
					(receipt.outcome === "cancelled" &&
						!receipt.laneResult &&
						!receipt.held) ||
					receipt.laneResult?.outcome === "deferred" ||
					receipt.laneResult?.outcome === "blocked")
					? "deferred"
					: "settled";
			if (receipt.laneResult?.outcome === "deferred")
				receipt.recheckAt = receipt.approvalWait
					? Date.now() + 60_000
					: laneDeferralAt(receipt.laneResult);
			else delete receipt.recheckAt;
			// A failed run's cause otherwise reaches only the Work note; keep it
			// in the dispatcher log too, between admitted and settled.
			if (receipt.outcome === "failed")
				this.host.log(
					"run-failed",
					receipt.itemId,
					`${receipt.failure ? `${receipt.failure.category} at ${receipt.failure.step}: ` : ""}${(receipt.note ?? "no note").slice(0, 600)}`,
				);
			this.host.log("settled", receipt.itemId, receipt.outcome);
			if (
				!sentComplete &&
				!handedInForReview &&
				!terminalCheck &&
				receipt.outcome === "succeeded"
			) {
				await this.complete(receipt, !!receipt.existingProof);
			}
		} catch (error) {
			if (
				error instanceof LaneResultRevisionError ||
				error instanceof LaneResultRefusedError
			)
				throw error;
			if (!settled && isMissingAgentSession(error)) {
				this.host.leases.missingSession(receipt);
				return;
			}
			if (
				!settled &&
				(receipt.laneResult || ownerUpdateRefusal(error)) &&
				error instanceof CliReadError &&
				/\bNOT_READY:/.test(error.message)
			)
				throw new LaneResultRefusedError(
					(error.message.match(/NOT_READY:[^"\\{]*/)?.[0] ?? error.message)
						.replace(/[\s—-]+$/, "")
						.slice(0, 600),
				);
			if (
				complete &&
				error instanceof CliReadError &&
				(error.status === 403 ||
					/\b(FORBIDDEN|BAD_REQUEST):/.test(error.message) ||
					error.code === "FORBIDDEN" ||
					error.code === "BAD_REQUEST")
			) {
				receipt.phase = "deferred";
				receipt.held = true;
				receipt.completionPending = false;
				receipt.completionError = error.message.slice(0, 600);
			}
			const darkWake = await this.host.deps.darkWake();
			this.host.log(
				darkWake ? "settlement-deferred" : "settlement-retained",
				receipt.itemId,
				darkWake ? "macOS dark wake" : String(error),
			);
		}
		this.host.save(path, receipt);
		if (settled) this.host.offers.reportProviderAllowances();
	}

	/**
	 * Answers, as this run's own session, the owner updates the agent never
	 * saw, saying so. A transient read failure is retried on the next pass;
	 * any other failure leaves the refusal to settle the Attempt failed.
	 */
	private async acknowledgeLateOwnerUpdates(receipt: Receipt) {
		const body = `Received by the runner after this run's agent had finished (Attempt ${receipt.attemptId}). The agent did not read or act on this update; the Attempt settles with the result it already had. A new run is needed to act on it.`;
		let acknowledged = 0;
		try {
			let cursor: unknown;
			for (let page = 0; page < 4; page++) {
				const listed = await this.host.call<{
					data?: Array<{
						request?: { id?: unknown; version?: unknown; subject?: unknown };
					}>;
					hasMore?: boolean;
					nextCursor?: unknown;
				}>(
					[
						"work",
						"interaction-list",
						"--input",
						JSON.stringify({
							workItemId: receipt.itemId,
							kinds: ["coordination"],
							subjectSearch: OWNER_UPDATE_SUBJECT,
							limit: 5,
							...(cursor ? { cursor } : {}),
						}),
					],
					receipt.session,
					receipt.executorKey,
				);
				for (const { request } of listed.data ?? []) {
					if (
						typeof request?.id !== "string" ||
						typeof request.version !== "number" ||
						request.subject !== OWNER_UPDATE_SUBJECT
					)
						continue;
					await this.host.call(
						[
							"work",
							"interaction-respond",
							request.id,
							"--input",
							JSON.stringify({
								expectedRequestVersion: request.version,
								responseKind: "coordination_update",
								resolvesRequest: false,
								body,
							}),
						],
						receipt.session,
						receipt.executorKey,
					);
					acknowledged++;
				}
				if (!listed.hasMore || !listed.nextCursor) break;
				cursor = listed.nextCursor;
			}
		} catch (error) {
			if (transientReadFailure(error)) throw error;
			this.host.log(
				"owner-update-acknowledgment-failed",
				receipt.itemId,
				String(error).slice(0, 400),
			);
		}
		this.host.log(
			"owner-update-acknowledged",
			receipt.itemId,
			`${acknowledged} owner update(s) arrived after the agent finished Attempt ${receipt.attemptId}; recorded as unread`,
		);
	}

	async complete(receipt: Receipt, recovered = false) {
		await completeWork(this.host, receipt, recovered);
	}
}

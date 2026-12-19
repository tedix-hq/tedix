import { existsSync } from "node:fs";
import type { WorkAttemptCloseoutResultSchema } from "@tedix/api-contract/schemas/work-item-record";
import type * as z from "zod";
import { recordDispatcherCompletion } from "./dispatcher-health-record";
import { CliReadError } from "./hooks/cli-json-read";
import { laneCommitChanges } from "./lane-git";
import { laneDeferralAt } from "./lane-receipt-schema";
import {
	boundedTelemetryTools,
	type Receipt,
	receiptCostMicros,
} from "./lane-receipts";
import {
	LaneResultRefusedError,
	LaneResultRevisionError,
} from "./lane-result-proof";
import { recordUnlandedCommits } from "./lane-retained-checkout";
import { isSettlementOutcome } from "./lane-retry-state";
import { recordRouteResult } from "./lane-route-health";
import { isMissingAgentSession } from "./lease-renewer";
import { leaseWritesStopped } from "./runner-leases";
import { completeWork } from "./runner-settlement-completion";
import { settlementEvidence } from "./runner-settlement-evidence";
import { settlementNote, settlementOutcome } from "./runner-settlement-helpers";
import type { SettlementHost } from "./runner-settlement-host";
import {
	acknowledgeLateOwnerUpdates,
	ownerUpdateRefusal,
} from "./runner-settlement-refusals";

function recordSettlementRoute(host: SettlementHost, receipt: Receipt) {
	const now = Date.now();
	receipt.routeHealthAt ??= now;
	try {
		recordRouteResult(host.directory, receipt, now);
	} catch (error) {
		host.log("route-health-write-failed", receipt.itemId, String(error));
	}
}

export async function closeoutAttempt(
	host: SettlementHost,
	receipt: Receipt,
	path: string,
	lease: { stop: () => void },
) {
	const failureClass =
		receipt.outcome === "expired" ||
		(receipt.outcome === "failed" &&
			(receipt.routing?.capacityRefused || receipt.failure?.source !== "agent"))
			? "environment"
			: receipt.outcome === "failed"
				? "task"
				: undefined;
	// Share the local failure before remote settlement makes the retry
	// visible to the other runners. Success must be confirmed first.
	if (failureClass === "environment") recordSettlementRoute(host, receipt);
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
	host.save(path, receipt);
	const statsRepo =
		receipt.repo && existsSync(receipt.repo)
			? receipt.repo
			: (receipt.sourceRepo ?? host.options.repo);
	const runnerChanges = statsRepo
		? await laneCommitChanges(statsRepo, receipt.commits ?? [])
		: null;
	if (await host.deps.darkWake()) {
		host.log("settlement-deferred", receipt.itemId, "macOS dark wake");
		return;
	}
	// A renewal already waiting is sent before the settlement; none follows it.
	lease.stop();
	if (leaseWritesStopped(receipt)) return;
	if (!isSettlementOutcome(receipt.outcome)) {
		host.log(
			"settlement-missing-outcome",
			receipt.itemId,
			"Settlement skipped: receipt has no terminal outcome; resume or reconciliation required",
		);
		host.save(path, receipt);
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
	const summary = `Result:\n${unlanded}${note}`.slice(0, 2000).trim();
	const outcome = settlementOutcome(receipt);
	const settleArgs = () => [
		"work",
		"settle",
		receipt.itemId,
		"--outcome",
		outcome,
		"--note",
		summary,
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
				usage: receipt.telemetry?.usage ?? receipt.runnerSample?.usage ?? null,
				...(receipt.pricing ? { runnerCostBasis: receipt.pricing.basis } : {}),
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
				...(receipt.approvalWait ? { approvalWait: receipt.approvalWait } : {}),
				...(receipt.recoveredCommits?.length
					? { recoveredCommits: receipt.recoveredCommits }
					: {}),
			},
		}),
	];
	try {
		let result: z.infer<typeof WorkAttemptCloseoutResultSchema> | undefined;
		const closeout = () =>
			host.call<z.infer<typeof WorkAttemptCloseoutResultSchema>>(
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
				delete receipt.oneOffSession;
				host.save(path, receipt);
				await acknowledgeLateOwnerUpdates(host, receipt);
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
				const work = await host.proof.checkResultFence(receipt);
				if (work.version === sentComplete.expectedWorkItemVersion) throw error;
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
				host.log(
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
			recordSettlementRoute(host, receipt);
		const work = result?.workItem;
		const attempt = result?.attempt;
		if (
			receipt.oneOffSession === receipt.session &&
			!!receipt.session &&
			work?.id === receipt.itemId &&
			work.disposition === "completed" &&
			work.completedAt &&
			attempt &&
			attempt.id === receipt.attemptId &&
			attempt.externalSessionKey === receipt.session &&
			attempt.finishedAt &&
			["succeeded", "landed_unverified"].includes(attempt.outcome ?? "") &&
			receipt.laneResult &&
			["completed", "landed_unverified"].includes(receipt.laneResult.outcome) &&
			attempt.summary === summary
		)
			receipt.resultDeliveredFor = attempt.id;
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
				host.directory,
				receipt.itemId,
				work.completedAt,
			);
			host.log("completed", receipt.itemId, "Work completion confirmed");
		}
		if (handedInForReview)
			host.log("handed-in", receipt.itemId, "Waiting for Work review");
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
			host.log(
				"run-failed",
				receipt.itemId,
				`${receipt.failure ? `${receipt.failure.category} at ${receipt.failure.step}: ` : ""}${(receipt.note ?? "no note").slice(0, 600)}`,
			);
		host.log("settled", receipt.itemId, receipt.outcome);
		if (
			!sentComplete &&
			!handedInForReview &&
			!terminalCheck &&
			receipt.outcome === "succeeded"
		) {
			await completeWork(host, receipt, !!receipt.existingProof);
		}
	} catch (error) {
		if (
			error instanceof LaneResultRevisionError ||
			error instanceof LaneResultRefusedError
		)
			throw error;
		if (!settled && isMissingAgentSession(error)) {
			host.leases.missingSession(receipt);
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
		const darkWake = await host.deps.darkWake();
		host.log(
			darkWake ? "settlement-deferred" : "settlement-retained",
			receipt.itemId,
			darkWake ? "macOS dark wake" : String(error),
		);
	}
	host.save(path, receipt);
	if (settled) host.offers.reportProviderAllowances();
}

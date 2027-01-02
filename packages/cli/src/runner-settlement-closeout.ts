import type { WorkAttemptCloseoutResultSchema } from "@tedix/api-contract/schemas/work-item-record";
import type * as z from "zod";
import { recordDispatcherCompletion } from "./dispatcher-health-record";
import { CliReadError } from "./hooks/cli-json-read";
import type { Receipt } from "./lane-receipts";
import {
	LaneResultRefusedError,
	LaneResultRevisionError,
} from "./lane-result-proof";
import { resultRefusalReason } from "./lane-result-proof-helpers";
import { recordUnlandedCommits } from "./lane-retained-checkout";
import { isSettlementOutcome } from "./lane-retry-state";
import { isMissingAgentSession } from "./lease-renewer";
import { leaseWritesStopped } from "./runner-leases";
import { readTaskResult } from "./lane-task-contract";
import { completeWork } from "./runner-settlement-completion";
import { settlementEvidence } from "./runner-settlement-evidence";
import { settlementNote, settlementOutcome } from "./runner-settlement-helpers";
import type { SettlementHost } from "./runner-settlement-host";
import {
	recordSettlementRoute,
	settlementCommitChanges,
	settlementFailureClass,
	settlementMetadata,
	updateSettledReceiptPhase,
} from "./runner-settlement-receipt";
import {
	acknowledgeLateOwnerUpdates,
	holdPausedCloseout,
	ownerUpdateRefusal,
} from "./runner-settlement-refusals";

export async function closeoutAttempt(
	host: SettlementHost,
	receipt: Receipt,
	path: string,
	lease: { stop: () => void },
) {
	const failureClass = settlementFailureClass(receipt);
	// Share the local failure before remote settlement makes the retry
	// visible to the other runners. Success must be confirmed first.
	if (failureClass === "environment") recordSettlementRoute(host, receipt);
	const unlanded = recordUnlandedCommits(receipt);
	const settlement = settlementEvidence(receipt);
	const requestedVersion = receipt.settlementWorkVersion ?? receipt.version;
	const complete =
		receipt.outcome === "succeeded" &&
		requestedVersion > (receipt.refusedCloseoutVersion ?? 0) &&
		(receipt.laneResult?.outcome === "completed" ||
			receipt.laneResult?.outcome === "already_satisfied")
			? {
					expectedWorkItemVersion: requestedVersion,
				}
			: undefined;
	host.save(path, receipt);
	const runnerChanges = await settlementCommitChanges(
		receipt,
		host.options.repo,
	);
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
	let task: Awaited<ReturnType<typeof readTaskResult>> = {};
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
			// Only a tedi has commits that the runner publishes.
			...(receipt.tediCommit && receipt.session?.startsWith("tedi:")
				? { tediCommit: receipt.tediCommit }
				: {}),
			metadata: {
				...settlementMetadata(receipt, failureClass, runnerChanges),
				...(task.taskResult ? { taskResult: task.taskResult } : {}),
			},
		}),
	];
	try {
		if (
			!sentComplete &&
			receipt.outcome === "succeeded" &&
			receipt.refusedCloseoutVersion !== undefined
		) {
			// A refused version may only be retried as Attempt settlement.
			// Recheck the accepted contract before reporting success for the Attempt.
			await host.proof.checkResultFence(receipt);
		}
		task = await readTaskResult(host, receipt);
		let result: z.infer<typeof WorkAttemptCloseoutResultSchema> | undefined;
		const closeout = () =>
			host
				.call<z.infer<typeof WorkAttemptCloseoutResultSchema>>(
					settleArgs(),
					receipt.session,
					receipt.executorKey,
				)
				.catch((error: unknown) => {
					if (
						sentComplete &&
						error instanceof CliReadError &&
						error.message.includes("Work changed before closeout.")
					) {
						receipt.refusedCloseoutVersion =
							sentComplete.expectedWorkItemVersion;
						host.save(path, receipt);
					}
					throw error;
				});
		// An owner comment that lands after the agent's last turn holds
		// closeout with nobody left to answer it; on 9-10 Dec five Work
		// Items retried like this every few minutes. Record it once as
		// received but unread, then close out; a second refusal settles failed.
		const settleOnce = async () => {
			try {
				return await closeout();
			} catch (error) {
				// A paused run's agent read nothing: only Tedix may close it out
				// past the update, after a person's Stop. Held below otherwise.
				if (!ownerUpdateRefusal(error) || receipt.paused) throw error;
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
				if (work.version > sentComplete.expectedWorkItemVersion)
					sentComplete = { expectedWorkItemVersion: work.version };
				else if (
					receipt.refusedCloseoutVersion ===
					sentComplete.expectedWorkItemVersion
				)
					sentComplete = undefined;
				else throw error;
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
		const earlierResultRecorded =
			work?.id === receipt.itemId &&
			work.version > receipt.version &&
			work.disposition !== "completed" &&
			attempt?.id === receipt.attemptId &&
			attempt?.externalSessionKey === receipt.session &&
			!!attempt?.finishedAt;
		const terminalCheck =
			receipt.laneResult?.outcome === "review_verdict" &&
			work?.id === receipt.itemId &&
			work.disposition === "completed";
		if (
			(sentComplete && !handedInForReview && !earlierResultRecorded) ||
			terminalCheck
		) {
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
		if (earlierResultRecorded && !handedInForReview)
			host.log(
				"settled-earlier-revision",
				receipt.itemId,
				`Recorded revision ${receipt.version}; Work is now revision ${work.version}`,
			);
		if (
			sentComplete ||
			handedInForReview ||
			terminalCheck ||
			earlierResultRecorded ||
			receipt.refusedCloseoutVersion !== undefined
		) {
			receipt.completionPending = false;
			delete receipt.completionError;
		}

		updateSettledReceiptPhase(receipt);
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
			!earlierResultRecorded &&
			receipt.refusedCloseoutVersion === undefined &&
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
		if (!settled && receipt.paused && ownerUpdateRefusal(error)) {
			await holdPausedCloseout(host, receipt, path);
			return;
		}
		// A custody refusal repeats on every retry, so a retained settlement
		// only lets the Attempt expire without its reason (26-27 Dec 2026).
		if (
			!settled &&
			error instanceof CliReadError &&
			(error.message.includes("Recovered commits require custody") ||
				((receipt.laneResult || ownerUpdateRefusal(error)) &&
					/\bNOT_READY:/.test(error.message)))
		)
			throw new LaneResultRefusedError(
				[resultRefusalReason(error.message), task.unmeasured]
					.filter(Boolean)
					.join(" "),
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

import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import { activityOutcomeText } from "@tedix/api-contract/utils/activity-feed-text";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import { sessionStatementFailure } from "./agent-failure";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { OpenCodeTerminalEvidence } from "./lane-receipt-io";
import { runnerFailure } from "./lane-receipt-schema";
import { type Receipt, undeclaredResultClaimsScopeDone } from "./lane-receipts";
import type { LaneRecoveryHost } from "./lane-recovery-host";
import { LaneOutcomeReadError, validateCheckResult } from "./lane-result";
import {
	formatLaneResultValidationError,
	parseLaneResult,
} from "./lane-result-parse";
import { admittedLaneFence } from "./lane-result-proof";
import type { LaneResult, LaneResultDeclaration } from "./lane-result-schema";
import { openCodeProviderFailureNote } from "./lane-routing";
import {
	reconcileLaneResultFence,
	LaneResultWorkMismatchError,
} from "./lane-wait";

export async function reconcileOpenCodeTerminalEvidence(
	host: LaneRecoveryHost,
	receipt: Receipt,
	evidence: Extract<
		OpenCodeTerminalEvidence,
		{ kind: "terminal_result" | "terminal_error" }
	>,
) {
	const path = host.path({ id: receipt.itemId, version: receipt.version });
	if (evidence.kind === "terminal_error") {
		receipt.phase = "settling";
		receipt.outcome = "failed";
		const statementFailure = evidence.staleReceipt
			? undefined
			: sessionStatementFailure(evidence.message, "OpenCode");
		if (statementFailure) {
			receipt.failure = {
				category: "session_store_unavailable",
				source: "runner",
				step: "execution_recovery",
				detail: statementFailure,
			};
			receipt.note = statementFailure;
		} else {
			const providerFailure = openCodeProviderFailureNote(evidence.message);
			const executor = LocalExecutorSchema.safeParse(
				receipt.session?.split(":")[0],
			).data;
			const cause = evidence.staleReceipt
				? "stale_receipt"
				: executor &&
					host.recordTurnRefusal(executor, evidence.message, providerFailure);
			if (cause) {
				receipt.failure = {
					category: cause,
					source: "runner",
					step: "execution_recovery",
				};
				receipt.note = evidence.staleReceipt
					? evidence.message
					: `${providerFailure ?? "Provider limit reached"}. Work can retry after backoff.`;
			} else {
				receipt.note = activityOutcomeText(evidence.message).slice(0, 1800);
			}
		}
		await host.recordUnpushedCommits(receipt);
		host.save(path, receipt);
		host.log(
			"terminal-evidence-reconciled",
			receipt.itemId,
			`OpenCode terminal error observed for ${receipt.attemptId}; settling failed`,
		);
		await host.settlement.settle(receipt);
		return;
	}
	const detail = await host.call<{ workItem?: DispatchItem }>([
		"work",
		"get",
		receipt.itemId,
		"--input",
		'{"detail":"full"}',
	]);
	const item = detail.workItem;
	if (item?.id !== receipt.itemId)
		throw new LaneOutcomeReadError(
			"Structured result retained: current Work is unavailable",
		);
	const isCheck = item.metadata?.reviewStep === "check";
	const admitted = admittedLaneFence({ ...item, version: receipt.version });
	receipt.outcome = "succeeded";
	receipt.note =
		receipt.answerBeforeResultCorrection ??
		activityOutcomeText(evidence.finalMessage).slice(0, 1800);
	receipt.pendingCommitProof = evidence.finalMessage;
	let declaration: LaneResultDeclaration | undefined;
	try {
		declaration = parseLaneResult(
			evidence.finalMessage,
			(warning) => host.log("session-result-warning", receipt.itemId, warning),
			admitted,
		);
		if (isCheck)
			declaration = validateCheckResult(
				declaration,
				item.metadata?.reviewVersion,
			);
	} catch (error) {
		const formatted = formatLaneResultValidationError(error);
		receipt.resultFormatError = true;
		if (
			isCheck ||
			(error instanceof z.ZodError &&
				error.issues.some((issue) => issue.path[0] === "outcome"))
		) {
			receipt.outcome = "failed";
			receipt.failure = runnerFailure(error, "result_validation");
			receipt.note = formatted.slice(0, 1800);
		} else {
			receipt.note = `${formatted.slice(0, 400)} ${receipt.note}`;
		}
	}
	if (receipt.outcome === "succeeded") {
		if (!declaration)
			receipt.note = `The final answer carried no valid result declaration; Attempt evidence decides settlement. ${receipt.note}`;
		let mismatch: Error | undefined;
		let result: LaneResult | undefined;
		if (declaration) {
			try {
				result = reconcileLaneResultFence(declaration, admitted, (warning) => {
					host.log("session-result-warning", receipt.itemId, warning);
					receipt.note = `${warning.slice(0, 600)} ${receipt.note}`;
				});
			} catch (error) {
				if (!(error instanceof LaneResultWorkMismatchError)) throw error;
				mismatch = error;
			}
		}
		if (mismatch) {
			receipt.outcome = "failed";
			receipt.failure = runnerFailure(mismatch, "result_validation");
			receipt.note = mismatch.message.slice(0, 1800);
		} else {
			receipt.laneResult = result;
			if (result?.outcome === "waiting_on_user") {
				receipt.outcome = "waiting_on_user";
				receipt.note = `Waiting on existing Interaction ${result.interactionId}; Work remains open.`;
			}
			if (result?.outcome === "blocked") {
				receipt.outcome = "cancelled";
				receipt.note = `Waiting on a ${result.blocked.kind} blocker. Work remains open.`;
			}
			if (result?.outcome === "deferred") {
				receipt.outcome = "cancelled";
				receipt.note = `Deferred: ${result.reason}. Work remains open.`;
			}
			if (result?.outcome === "landed_unverified")
				receipt.note = `Landed, result not confirmed: ${result.unverified}. ${receipt.note}`;
			if (result?.outcome === "incomplete") {
				receipt.outcome = "failed";
				receipt.note = `Accepted outcome incomplete: ${result.remaining}. ${receipt.note}`;
			}
		}
	}
	receipt.phase = "settling";
	await host.recordUnpushedCommits(receipt);
	host.save(path, receipt);
	host.log(
		"terminal-evidence-reconciled",
		receipt.itemId,
		`OpenCode terminal result observed for ${receipt.attemptId}; settling ${receipt.outcome}`,
	);
	await host.settlement.settle(receipt);
}

/**
 * A finished run without a valid declaration is not automatically a
 * failure: a commit already landed under this Attempt's custody or its
 * session left a result comment proves the delivery itself. When recovery
 * finds landed commits without a valid declaration, it settles
 * landed_unverified and leaves the Work open unless the Attempt's last note
 * or result clearly says the scope is done. Only then does the dispatcher
 * write the recovered outcome under the admitted fence; the ordinary
 * settlement proof still runs after it.
 */
export async function recoverUndeclaredResult(
	host: LaneRecoveryHost,
	receipt: Receipt,
) {
	let detail: { workItem?: DispatchItem; comments?: WorkItemComment[] };
	try {
		detail = await host.call(
			["work", "get", receipt.itemId, "--input", '{"detail":"full"}'],
			receipt.session,
			receipt.executorKey,
		);
	} catch (error) {
		throw new LaneOutcomeReadError(String(error));
	}
	const comment = (detail.comments ?? [])
		.filter(
			(row) =>
				row.authorType === "external_agent" &&
				row.authorId === receipt.executorKey &&
				isRecord(row.metadata) &&
				row.metadata.agentSession === receipt.session,
		)
		.at(-1);
	const evidence = [
		receipt.commits?.length
			? `${receipt.commits.length} landed commit${receipt.commits.length === 1 ? "" : "s"}`
			: undefined,
		comment ? `result comment ${comment.id}` : undefined,
	].filter(Boolean);
	const contract = detail.workItem?.acceptanceContract;
	if (
		!evidence.length ||
		detail.workItem?.id !== receipt.itemId ||
		detail.workItem.version !== receipt.version ||
		detail.workItem.disposition !== "accepted" ||
		!contract ||
		!Number.isInteger(contract.version) ||
		contract.version < 1 ||
		typeof contract.doneLooksLike !== "string" ||
		!contract.doneLooksLike
	) {
		receipt.outcome = "failed";
		receipt.note = `Accepted outcome was not explicitly declared completed and no landed commit or session result comment proves this Attempt delivered. Work remains open. ${receipt.note}`;
		return;
	}
	if (
		receipt.commits?.length &&
		!undeclaredResultClaimsScopeDone(receipt.pendingCommitProof, comment?.body)
	) {
		receipt.laneResult = {
			outcome: "landed_unverified",
			workItemId: receipt.itemId,
			workVersion: receipt.version,
			contractVersion: contract.version,
			outcomeText: contract.doneLooksLike,
			unverified:
				"Attempt landed commits without a result declaration confirming the scope is done; verification is required.",
		};
		await host.proof.checkResultFence(receipt);
		receipt.outcome = "landed_unverified";
		receipt.note = `Result declaration recovered as landed_unverified from Attempt evidence (${evidence.join(", ")}); Work remains open for verification. ${receipt.note}`;
		return;
	}
	receipt.laneResult = {
		outcome: "completed",
		workItemId: receipt.itemId,
		workVersion: receipt.version,
		contractVersion: contract.version,
		outcomeText: contract.doneLooksLike,
	};
	await host.proof.checkResultFence(receipt);
	receipt.note = `Result declaration recovered from Attempt evidence (${evidence.join(", ")}). ${receipt.note}`;
}

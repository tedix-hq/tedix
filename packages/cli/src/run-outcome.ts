import { activityOutcomeText } from "@tedix/api-contract/utils/activity-feed-text";
import { t3ProviderKey } from "@tedix/api-contract/utils/routing-route";
import * as z from "zod";
import { validateCheckResult } from "./lane-result";
import {
	formatLaneResultValidationError,
	parseLaneResult,
	parseCodexLaneResult,
} from "./lane-result-parse";
import { reconcileLaneResultFence } from "./lane-wait";
import type { LaneResultDeclaration } from "./lane-result-schema";
import { existsSync, readFileSync } from "node:fs";
import {
	openCodeProviderFailureNote,
	PROVIDER_AUTH_FAILURE_NOTE,
	PROVIDER_PERMISSION_FAILURE_NOTE,
	PROVIDER_ROUTE_FAILURE_NOTE,
} from "./lane-routing";
import type { runSettlementHost } from "./runner-run-hosts";
import type { PreparedRunState } from "./runner-run";
import type { SteerRunResult } from "./run-steering";
import { CONTACT_LOST_EXIT } from "./agent-unavailable";
import { queueRunCommitLanding } from "./run-commit-proof";

export function createRunResultReader(
	{ executorTraits, fence, receipt }: SteerRunResult,
	lastFile: () => string,
) {
	const format = executorTraits.schemaResult
		? "Return one JSON object matching --output-schema, without a prefix or Markdown."
		: "End with one plain-text line in the form TEDIX_LANE_RESULT <json>, with a single JSON object and no backticks.";
	const read = (message: string, warn: (warning: string) => void) => {
		if (!executorTraits.schemaResult)
			return parseLaneResult(message, warn, fence);
		if (!existsSync(lastFile()))
			throw new Error(
				"Codex lane result file is missing; no structured result was written",
			);
		const text = readFileSync(lastFile(), "utf8");
		try {
			return parseCodexLaneResult(text, warn);
		} catch (error) {
			const detail =
				error instanceof SyntaxError
					? error.message
					: formatLaneResultValidationError(error);
			throw new Error(
				`Codex lane result file is invalid: ${detail.slice(0, 1000)}`,
			);
		}
	};
	const message = () =>
		executorTraits.remoteTurn
			? (receipt.telemetry?.finalMessage ?? "")
			: receipt.telemetry?.finalMessage ||
				(existsSync(lastFile())
					? readFileSync(lastFile(), "utf8")
					: "No final message");
	return { format, read, message };
}

export function mapRunOutcome(
	runner: ReturnType<typeof runSettlementHost>,
	laneState: PreparedRunState,
	input: SteerRunResult,
	reader: ReturnType<typeof createRunResultReader>,
	{
		exit,
		last,
		landsSource,
	}: { exit: number; last: string; landsSource: boolean },
) {
	const {
		definition,
		executor,
		executorTraits,
		fence,
		isCheck,
		item,
		receipt,
		run,
		thread,
	} = input;
	const {
		format: resultFormat,
		read: readDeclaration,
		message: turnMessage,
	} = reader;
	// Older lanes may leave the provider error as bare JSON instead of a marker.
	const runMessage = receipt.telemetry?.finalMessage ?? "";
	const providerFailure = openCodeProviderFailureNote(runMessage);
	const setupFailure =
		providerFailure?.startsWith(PROVIDER_PERMISSION_FAILURE_NOTE) &&
		!/^\s*TEDIX_LANE_RESULT\b/m.test(runMessage);
	const providerFault =
		exit !== 0 &&
		receipt.failure?.category !== "session_store_unavailable" &&
		!run.stop &&
		!receipt.approvalWait &&
		!!providerFailure &&
		(setupFailure ||
			runMessage.includes(PROVIDER_AUTH_FAILURE_NOTE) ||
			runMessage.includes(PROVIDER_ROUTE_FAILURE_NOTE) ||
			(executorTraits.providerFailureDiagnostics &&
				runMessage.trimStart().startsWith("{")) ||
			(executorTraits.perProviderBackoff &&
				providerFailure === PROVIDER_AUTH_FAILURE_NOTE));
	if (!providerFault && runner.budgets[executor]?.backoffKind === "auth") {
		// The chain of identical sign-in failures is over — the run
		// either recovered or failed differently — so its wait does not
		// grow into an unrelated failure.
		delete runner.budgets[executor]!.backoffUntil;
		delete runner.budgets[executor]!.backoffKind;
		delete runner.budgets[executor]!.consecutiveLimits;
		runner.saveBudgets();
	}
	// A final message that declares the lane's result is the agent's own
	// answer, not a provider refusal, even when its summary mentions rate
	// limits or quotas (Work c6befc89, 12 Dec 2026).
	const agentAnswered = /^\s*TEDIX_LANE_RESULT\b/m.test(runMessage);
	if (
		exit !== 0 &&
		receipt.failure?.category !== "session_store_unavailable" &&
		!receipt.providerRecovery &&
		!run.stop &&
		!receipt.approvalWait &&
		(providerFault || !agentAnswered)
	) {
		const refusal = runner.recordTurnRefusal(
			executor,
			runMessage,
			providerFault ? providerFailure : undefined,
			executorTraits.perProviderBackoff
				? setupFailure
					? `${thread.modelProvider}/${thread.model}`
					: t3ProviderKey(thread.modelProvider, thread.model)
				: undefined,
			definition?.limitMessages,
		);
		if (refusal) {
			receipt.failure = {
				category: refusal,
				step: "execution",
				source: "runner",
				...(refusal === "provider_setup" && providerFailure
					? { detail: providerFailure }
					: {}),
			};
			if (refusal === "provider_quota" && receipt.routing)
				receipt.routing.capacityRefused = true;
		}
	}
	receipt.outcome =
		exit === 0 && receipt.telemetry?.outcome === "succeeded"
			? "succeeded"
			: "failed";
	if (receipt.telemetry?.outcome === "stopped" && !run.stop)
		receipt.interrupted = true;
	if (receipt.interrupted) receipt.outcome = "expired";
	const finalMessage = turnMessage();
	receipt.transportInterrupted =
		exit !== 0 &&
		(receipt.transportInterrupted === true ||
			(executorTraits.remoteTurn && exit === CONTACT_LOST_EXIT) ||
			(!executorTraits.ignoresTransportDisconnectText &&
				/\b(?:stream disconnected before completion|broken pipe|connection reset by peer|socket hang up|ECONNRESET|EPIPE)\b/i.test(
					finalMessage,
				)));
	receipt.note =
		receipt.answerBeforeResultCorrection ??
		activityOutcomeText(finalMessage).slice(0, 1800);
	if (providerFault && providerFailure) {
		receipt.note = `${providerFailure}. Work can retry after backoff.`;
	}
	// A final message that is only a provider limit is not the Work's
	// result: the Work restarts on another provider instead.
	if (receipt.routing?.capacityRefused && exit !== 0) {
		// The provider's own wording stays in the lane log; it is not
		// part of the Work's result.
		runner.log(
			"provider-limit",
			receipt.itemId,
			`${thread.modelProvider ?? executor}: ${activityOutcomeText(finalMessage)}`.slice(
				0,
				600,
			),
		);
		receipt.note = `Provider limit reached on ${thread.modelProvider ?? executor}; the Work restarts on another provider.`;
	} else if (receipt.outcome !== "expired" && !providerFault)
		receipt.pendingCommitProof = finalMessage;
	if (run.stop) {
		// A stop is the person's verdict on this version of the task: no
		// result is read and the runner does not start it again.
		receipt.outcome = "cancelled";
		receipt.transportInterrupted = false;
		receipt.held = true;
		// Nobody reviews the commit of a run a person stopped.
		if (receipt.tediCommit?.state === "needs_review") delete receipt.tediCommit;
		receipt.note = "Stopped by a person";
		delete receipt.pendingCommitProof;
		runner.log("execution-held", item.id, receipt.note);
	} else if (receipt.approvalWait) {
		receipt.outcome = "cancelled";
		delete receipt.interrupted;
		delete receipt.pendingCommitProof;
		receipt.laneResult = {
			...fence,
			outcome: "deferred",
			reason: `Waiting for exact-call approval ${receipt.approvalWait.id}`,
		};
		receipt.note = receipt.laneResult.reason;
	} else if (exit === 0 && receipt.outcome === "succeeded") {
		laneState.failureStep = "result_validation";
		let declaration: LaneResultDeclaration | undefined;
		try {
			if (!(landsSource && executorTraits.schemaResult && !existsSync(last)))
				declaration = readDeclaration(finalMessage, (warning) =>
					runner.log("session-result-warning", item.id, warning),
				);
			if (executorTraits.schemaResult && declaration)
				receipt.pendingCommitProof = `${finalMessage}\n${JSON.stringify(declaration)}`;
			if (!declaration) {
				receipt.resultFormatError = receipt.resultCorrectionRequested;
				runner.log(
					"session-result-unreadable",
					item.id,
					`Attempt ${receipt.attemptId}: missing result. ${resultFormat}`,
				);
				receipt.note = `The final answer is missing a result declaration. ${resultFormat} Attempt evidence decides settlement. ${receipt.note}`;
			}
		} catch (error) {
			receipt.resultFormatError = true;
			const formatted = formatLaneResultValidationError(error);
			runner.log(
				"session-result-unreadable",
				item.id,
				`Attempt ${receipt.attemptId}: unreadable result. ${resultFormat}`,
			);
			if (
				executorTraits.schemaResult ||
				isCheck ||
				(error instanceof z.ZodError &&
					error.issues.some((issue) => issue.path[0] === "outcome"))
			)
				throw new Error(`${resultFormat} ${formatted}`, { cause: error });
			// An unreadable declaration is still no declaration: settlement
			// recovers the outcome from Attempt evidence when it exists.
			receipt.note = `The final answer has an unreadable result declaration. ${resultFormat} ${formatted.slice(0, 400)} Attempt evidence decides settlement. ${receipt.note}`;
		}
		if (isCheck)
			declaration = validateCheckResult(
				declaration,
				item.metadata?.reviewVersion,
			);
		const result =
			declaration &&
			reconcileLaneResultFence(declaration, fence, (warning) => {
				runner.log("session-result-warning", item.id, warning);
				receipt.note = `${warning.slice(0, 600)} ${receipt.note}`;
			});
		receipt.laneResult = result;
		if (result && receipt.resultCorrectionRequested)
			runner.log(
				"session-result-corrected",
				item.id,
				`Attempt ${receipt.attemptId}`,
			);
		if (result?.outcome === "waiting_on_user") {
			receipt.outcome = "waiting_on_user";
			receipt.note = `Waiting on existing Interaction ${result.interactionId}; Work remains open.`;
		}
		if (result?.outcome === "blocked") {
			receipt.outcome = "cancelled";
			receipt.note =
				result.blocked.kind === "approval"
					? `Waiting for approval ${result.blocked.proposalId}. Work remains open.`
					: `Waiting on a ${result.blocked.kind} blocker. Work remains open.`;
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
	queueRunCommitLanding(receipt, {
		exit,
		finalMessage,
		landsSource,
		last,
		providerFault,
		schemaResult: executorTraits.schemaResult,
		stopped: !!run.stop,
	});
}

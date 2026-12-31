import { ownProviderFailedText } from "@tedix/api-contract/schemas/model-fallback";
import {
	readCreditStop,
	taskCreditStopGuidance,
} from "@tedix/api-contract/schemas/runtime-entitlements";

const TURN_FAILURE_NOTICE_PREFIX =
	/^This turn ended without a reply\b[^]*?\bReason:\s*/;

/**
 * Plain-English reading of a runtime failure reason, with the one next step
 * the operator can take. Each entry names a runtime error family the
 * delegated turn can die with (`runtime-error-settlement.ts`, the billing
 * admission denial, the residency gate). Tenant-free by construction: only
 * the reason's own detail (a tool name, a run id) is echoed back.
 */
const FAILURE_READINGS: ReadonlyArray<{
	match: RegExp;
	reason: (match: RegExpMatchArray) => string;
	nextStep: string;
}> = [
	{
		match: /^capability tool unavailable:\s*([^;]+)/i,
		reason: (m) =>
			`The plan asked for a tool the worker cannot use (${m[1]?.trim() ?? "unknown"}).`,
		nextStep: "Ask again in Home; it will plan the tools differently.",
	},
	{
		match: /^capability gap:\s*([^;]+)/i,
		reason: (m) =>
			`The worker is missing a capability this task needs (${m[1]?.trim() ?? "unknown"}).`,
		nextStep: "Ask again in Home; it will route the task differently.",
	},
	{
		match: /^Chat inference denied for (?:canceled or )?stopped run\b/i,
		reason: () => "The run was stopped before the worker could answer.",
		nextStep: "Send the request again to start a fresh run.",
	},
	// Preflight reasons carry gateway, tool and scope text; the reply names the
	// kind of problem and the run details keep the rest.
	{
		match:
			/^Delegation preflight failed:\s*(?:the tedi's tool connection could not be read|child MCP credential unavailable|tool authority (?:result )?could not be (?:read|verified))/i,
		reason: () =>
			"The hand-off could not start because the worker's tool connection could not be checked.",
		nextStep:
			"Send the request again; if it repeats, check the worker's connected apps.",
	},
	{
		match:
			/^Delegation preflight failed:\s*\S+ is unavailable or unauthorized\b/i,
		reason: () =>
			"The hand-off could not start because the worker does not have access to a tool this task needs.",
		nextStep:
			"Ask an administrator to grant that access, or ask Home to use a worker that has it.",
	},
	{
		match: /^Delegation preflight failed:\s*missing capabilities\b/i,
		reason: () =>
			"The hand-off could not start because the worker is missing a capability this task needs.",
		nextStep: "Ask Home to retry with a worker that has it.",
	},
	{
		match:
			/^Delegation preflight failed:\s*\S+ reaches its tenant connection only through the provider's embedded assistant\b/i,
		reason: () =>
			"The hand-off could not start because this source can only be reached through the provider's own assistant.",
		nextStep: "Ask the question in that assistant instead.",
	},
	{
		match:
			/^Delegation preflight failed:\s*empty or unready native repository checkout\b/i,
		reason: () =>
			"The hand-off could not start because the worker has no prepared copy of the repository.",
		nextStep:
			"Ask Home to prepare the checkout or narrow the sources, then try again.",
	},
	{
		match: /^Delegation preflight failed:/i,
		reason: () => "The hand-off could not start.",
		nextStep:
			"Ask Home to retry with a worker that has access to the required source or tool.",
	},
	{
		match: /^delegated_work_authority_lost\b/i,
		reason: () => "The worker lost its hold on this Work Item mid-turn.",
		nextStep: "Send the request again to start a fresh run.",
	},
	{
		match:
			/(?:RESIDENCY_POLICY_UNAVAILABLE|residency_policy_unavailable|data residency setting could not be verified)/i,
		reason: () =>
			"The organization's data residency setting could not be read, so no model request was sent.",
		nextStep:
			"Try again; if it repeats, an administrator should check the residency setting.",
	},
	{
		match: /Inference blocked by billing policy:\s*(eu_[a-z_]+)/i,
		reason: () =>
			"This organization requires EU model processing and no verified EU provider route is configured.",
		nextStep: "An administrator must configure the EU provider and credential.",
	},
	{
		match: /Inference blocked by billing policy:\s*([a-z_]+)/i,
		reason: (m) =>
			`The billing policy blocked inference (${m[1] ?? "unknown"}).`,
		nextStep: "Check the organization's credits and plan, then try again.",
	},
	{
		match: /inference budget|budget exhausted/i,
		reason: () => "The daily inference budget is exhausted.",
		nextStep: "It will run again once the budget window resets.",
	},
	{
		match: /^Durable provider-call ceiling reached/i,
		reason: () => "The worker hit its per-run model-call limit.",
		nextStep: "Ask again with a narrower task.",
	},
	{
		match: /Runtime dropped before emitting a terminal event|orphan sweep/i,
		reason: () => "The worker stopped before it started on this request.",
		nextStep: "Send the request again to retry.",
	},
	{
		match: /^Delegated child dispatch timed out\b/i,
		reason: () => "The worker never confirmed that it picked up this request.",
		nextStep:
			"Check the run details before sending it again, in case it is still running.",
	},
	{
		match: /^Model turn failed:.*\b(?:idle timeout|timed? ?out|deadline)\b/i,
		reason: () => "The model stopped responding before it finished.",
		nextStep: "Send the request again to retry.",
	},
	{
		match: /^Model turn failed:/i,
		reason: () => "The model request failed before an answer came back.",
		nextStep: "Send the request again to retry.",
	},
];

/** Shown when the failure has no plain reading; the raw reason stays in run details. */
const UNREAD_FAILURE_NOTICE =
	"I couldn't finish this request. The worker stopped before it produced an answer. Send the request again to retry.";

/**
 * One operator-facing line for a delegated turn that failed before producing
 * anything: the real reason in plain English, once, plus the one next step.
 * `null` when the message is not a runtime failure notice.
 */
export function delegationFailureNotice(finalMessage: string): string | null {
	const trimmed = finalMessage.trim();
	const noticeMatch = TURN_FAILURE_NOTICE_PREFIX.exec(trimmed);
	const raw = noticeMatch ? trimmed.slice(noticeMatch[0].length) : trimmed;
	const reasonText = raw
		.replace(/^workflow errored before terminal:\s*/i, "")
		.replace(/\s+/g, " ")
		.trim();
	const ownProvider = ownProviderFailedText(reasonText);
	if (ownProvider) return `I couldn't finish this request. ${ownProvider}`;
	const creditStop = readCreditStop(reasonText);
	if (creditStop) return taskCreditStopGuidance(creditStop.code);
	const reading = FAILURE_READINGS.find((entry) =>
		entry.match.test(reasonText),
	);
	if (reading) {
		const match = reasonText.match(reading.match) as RegExpMatchArray;
		return `I couldn't finish this request. ${reading.reason(match)} ${reading.nextStep}`;
	}
	// Provider, runtime and stack text never reaches the reply; the run's
	// details (`childRunPreview`, `delegationFailure`) keep the exact reason.
	return noticeMatch ? UNREAD_FAILURE_NOTICE : null;
}

/**
 * The reply for a failed delegation with no message of its own, such as a
 * dispatch failure or an orphan sweep. The preview stays in run details.
 */
export function failedPreviewNotice(
	preview: string | null | undefined,
): string {
	const reason = (preview ?? "")
		.replace(/^Delegated child dispatch failed:\s*/i, "")
		.trim();
	return (
		delegationFailureNotice(
			`This turn ended without a reply. Reason: ${reason || "unknown error"}`,
		) ?? UNREAD_FAILURE_NOTICE
	);
}

// Replies stored before failure readings stopped echoing the raw reason.
const LEGACY_ECHOED_FAILURE =
	/^I couldn't finish this request\. (?:The worker's turn failed before it produced anything: ([^]*)|Nothing was produced)\. Please try again\.$/;
const LEGACY_RELAYED_FAILURE = /^I couldn't finish this request\.\s+/;
const LEGACY_FAILED_EVIDENCE =
	/^The delegated tedi reported that the assignment failed\.(?: Latest evidence: ([^]*))?$/;
const LEGACY_PREFLIGHT_FAILURE =
	/^I couldn't finish this request\. The hand-off could not start: ([^]*)\. Ask Home to retry with a worker that has access to the required source or tool\.$/;

/**
 * Display text for a stored delegation completion: a failure reply written
 * by an earlier build (raw reason echoed or relayed verbatim) reads as the
 * same plain sentence a new failure gets. Any other reply is unchanged.
 */
export function plainDelegationFailureContent(content: string): string {
	const trimmed = content.trim();
	const echoed = LEGACY_ECHOED_FAILURE.exec(trimmed);
	if (echoed)
		return (
			delegationFailureNotice(
				`This turn ended without a reply. Reason: ${echoed[1] ?? "unknown error"}`,
			) ?? content
		);
	const evidence = LEGACY_FAILED_EVIDENCE.exec(trimmed);
	if (evidence) return failedPreviewNotice(evidence[1]);
	const preflight = LEGACY_PREFLIGHT_FAILURE.exec(trimmed);
	if (preflight)
		return failedPreviewNotice(
			`Delegation preflight failed: ${preflight[1] ?? ""}`,
		);
	const relayed = trimmed.replace(LEGACY_RELAYED_FAILURE, "");
	if (TURN_FAILURE_NOTICE_PREFIX.test(relayed))
		return delegationFailureNotice(relayed) ?? content;
	return content;
}

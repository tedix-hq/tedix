import type {
	ApprovalDecidedBy,
	ApprovalRequest,
} from "@tedix/api-contract/contracts/tedi-approvals";
import {
	type OwnerToolExecutionNextStep,
	ownerToolExecutionNextStep,
	ownerToolExecutionOutcome,
	parseOwnerToolExecution,
} from "@tedix/api-contract/utils/owner-tool-execution";
import type { HistoryEntry, Tone } from "@/components/activity-history-entry";
import { approvalInputs } from "@/lib/approval-inputs";
import { MCP_TOOL_CALL, mcpApprovalContext } from "@/lib/mcp-approval-context";
import { machineApprovalData } from "./machine-approval-review";
import {
	appLabel,
	plainApprovalTitle,
	plainExecutionError,
	plainToolTitle,
	stripRawUuids,
} from "@/lib/approval-titles";

const EXECUTION_STATUS = {
	queued: { label: "Queued", tone: "warning" },
	running: { label: "Running", tone: "warning" },
	executed: { label: "Done", tone: "success" },
	failed: { label: "Failed", tone: "error" },
} as const;

const APPROVAL_STATUS: Record<
	Exclude<ApprovalRequest["status"], "pending">,
	{ label: string; tone: Tone }
> = {
	approved: { label: "Approved", tone: "success" },
	rejected: { label: "Rejected", tone: "error" },
	expired: { label: "Expired", tone: "warning" },
	cancelled: { label: "Withdrawn", tone: "secondary" },
};

const DISMISSIBLE: ReadonlySet<OwnerToolExecutionNextStep> = new Set([
	"retry",
	"requester",
	"outcome_unknown",
	"final",
]);

/** Resolved without a person: the org's autonomy policy or a saved rule. */
export function isAutomaticApproval(
	approval: Pick<ApprovalRequest, "status" | "resolvedBy" | "resolution">,
): boolean {
	return (
		approval.status === "approved" &&
		(approval.resolvedBy === "policy" ||
			/^auto-approved by rule\b/i.test(approval.resolution ?? ""))
	);
}

const DECIDED_VERB = {
	approved: "Approved",
	rejected: "Rejected",
	cancelled: "Withdrawn",
} as const;

/** What a saved rule covers, such as "Send email in Gmail". */
function ruleLabel(rule: NonNullable<ApprovalDecidedBy["rule"]>): string {
	const [app, ...tool] = rule.toolSlug?.split(".") ?? [];
	if (app && tool.length)
		return `${plainToolTitle(tool.join("."))} in ${appLabel(app)}`;
	const kind = plainToolTitle(rule.actionType).toLowerCase();
	return rule.verb ? `“${rule.verb}” ${kind} requests` : `any ${kind} request`;
}

/** Who or which rule decided an answered request, as one phrase. */
export function decidedByLabel({
	status,
	decision,
}: Pick<ApprovalRequest, "status" | "decision">): string | null {
	if (!decision || status === "pending" || status === "expired") return null;
	const verb = DECIDED_VERB[status];
	if (decision.by === "rule") {
		const { rule, name } = decision;
		const saved = rule
			? `a saved rule: ${ruleLabel(rule)}${rule.createdByName ? ` (saved by ${rule.createdByName})` : ""}`
			: "a saved rule that has since been deleted";
		return `${verb} by ${saved}${name ? `, applied by ${name}` : ""}`;
	}
	if (decision.by === "policy")
		return `${verb} automatically by Tedix policy${decision.reason ? `: ${stripRawUuids(decision.reason)}` : ""}`;
	if (decision.by === "api_key") return `${verb} with an API key`;
	const name =
		decision.name ??
		(decision.by === "agent"
			? "an agent no longer listed"
			: "someone no longer listed");
	return `${verb} by ${name}${decision.forName ? ` for ${decision.forName}` : ""}`;
}

/** Who has to act, in words, when an owner's Retry cannot help. */
export function executionDirection(
	nextStep: OwnerToolExecutionNextStep,
	{ who, where }: { who: string | null; where: string | null },
): string | null {
	const app = where ?? "the app";
	if (nextStep === "requester")
		return `Only the requester can use this connection. Ask ${who ?? "the requester"} to check access to ${app}.`;
	if (nextStep === "outcome_unknown")
		return `It may have reached ${app} before the run was cut off, so Tedix will not run it again. Check ${app} before requesting another run.`;
	return null;
}

/** Notes Tedix writes itself; they say nothing about why. */
const STOCK_NOTE =
	/^(?:approved|rejected) (?:in|from) Tedix\b|^Decide for me:/i;

/** Why a person decided as they did, when they said so. */
export function decisionReason(
	approval: Pick<ApprovalRequest, "resolution">,
): string | null {
	const note = approval.resolution?.trim();
	return note && !STOCK_NOTE.test(note) ? note : null;
}

function payloadString(
	payload: Record<string, unknown>,
	key: string,
): string | null {
	const value = payload[key];
	return typeof value === "string" && value.trim() ? value : null;
}

/** Decided, expired and cancelled requests as History rows (pending stays in Needs review). */
export function approvalHistoryEntries(
	approvals: readonly ApprovalRequest[],
	tediNames: Record<string, string>,
): HistoryEntry[] {
	return approvals.flatMap((approval): HistoryEntry[] => {
		if (approval.status === "pending") return [];
		const automatic = isAutomaticApproval(approval);
		const payload = approval.payload as Record<string, unknown>;
		const conversationId = payloadString(payload, "conversationId");
		const workItemId = payloadString(payload, "workItemId");
		const executionRecord = parseOwnerToolExecution(payload.execution);
		const open = Date.parse(approval.expiresAt) > Date.now();
		const where = appLabel(payloadString(payload, "appSlug"));
		// A tool call is filed under the approver's tedi; name the one that asked.
		const askedBy =
			approval.actionType === MCP_TOOL_CALL
				? mcpApprovalContext(payload, tediNames).tediId
				: approval.tediId;
		const who = (askedBy && tediNames[askedBy]) || null;
		const nextStep = ownerToolExecutionNextStep(executionRecord, {
			consumedAt: payloadString(payload, "consumedAt"),
		});
		const rawExecution =
			executionDirection(nextStep, { who, where }) ??
			(executionRecord?.status === "failed" &&
			executionRecord.error?.includes("was re-published as read-only")
				? "The tool changed to read-only after approval. The action did not run."
				: executionRecord?.status === "failed" &&
					  executionRecord.error?.includes(
							"approving owner must execute with their own verified",
					  )
					? "Only the person who approved this action can run it with their connection. The app received no request."
					: executionRecord?.status === "failed" && executionRecord.error
						? plainExecutionError(executionRecord.error, where)
						: ownerToolExecutionOutcome(executionRecord));
		let execution = rawExecution ? stripRawUuids(rawExecution) : null;
		if (executionRecord?.status === "failed" && !executionRecord.dismissedAt) {
			const error = executionRecord.error ?? "";
			const app = where ?? "the app";
			const used = Boolean(payloadString(payload, "consumedAt"));
			const detail =
				error === "Execution details are available to the requester"
					? "The requester can see the error."
					: (execution || "The run failed").replace(/([^.!?])$/, "$1.");
			if (used) {
				execution = `${detail} This approval was used. Check ${app} for changes before requesting another run.`;
			} else if (error.includes("Work changed since this call was requested")) {
				execution =
					"The Work changed after the request. Ask the agent to submit a new request for the current Work.";
			} else if (error.includes("is for a different call (")) {
				execution =
					"The action no longer matches what you approved. Ask the requester to check the inputs and send a new request.";
			} else if (!open) {
				execution = `${detail} This approval expired. Check ${app} before requesting another run.`;
			} else if (nextStep === "final") {
				execution = `${detail} This approval cannot be reused. Ask the requester to check the error and send a corrected request.`;
			}
		}
		// Retry only where the server accepts it; the rest can be dismissed.
		const retry =
			open && nextStep === "retry" ? { approvalId: approval.id } : undefined;
		const dismiss = open
			? executionRecord?.status === "queued"
				? { approvalId: approval.id, label: "Stop" as const }
				: DISMISSIBLE.has(nextStep)
					? { approvalId: approval.id }
					: undefined
			: undefined;
		const reason = decisionReason(approval);
		const how = execution
			? execution
			: automatic
				? null
				: approval.status === "expired"
					? "No one answered in time, so it did not run"
					: approval.status === "approved"
						? conversationId
							? "Approved. Open the chat to check what happened next."
							: "Approved. Tedix has no record yet that it ran."
						: approval.status === "rejected"
							? reason
								? `Reason: ${reason}`
								: "It did not happen. No reason was given."
							: stripRawUuids(
									approval.resolution ??
										"Withdrawn. A new request is needed to continue.",
								);
		const decidedBy = decidedByLabel(approval);
		return [
			{
				...(decidedBy ? { decidedBy } : {}),
				key: `approval:${approval.id}`,
				filter: automatic ? "automatic" : "approvals",
				needsAttention: open && nextStep !== "none",
				status: executionRecord
					? nextStep === "outcome_unknown"
						? { label: "Outcome unknown", tone: "warning" }
						: executionRecord.dismissedAt
							? { label: "Dismissed", tone: "secondary" }
							: EXECUTION_STATUS[executionRecord.status]
					: automatic
						? { label: "Auto-approved", tone: "outline" }
						: APPROVAL_STATUS[approval.status],
				title: plainApprovalTitle(
					approval.review.summary || approval.description,
					payload,
				),
				who,
				where,
				how,
				inputs: machineApprovalData(approval.payload)
					? []
					: approvalInputs(payload.args).inputs,
				at: approval.resolvedAt ?? approval.createdAt,
				href: conversationId
					? {
							label: "Open chat",
							to: `/chat?conversation=${encodeURIComponent(conversationId)}`,
						}
					: workItemId
						? {
								label: "Open task",
								to: `/work/items/${encodeURIComponent(workItemId)}`,
							}
						: null,
				...(retry ? { retry } : {}),
				...(dismiss ? { dismiss } : {}),
			},
		];
	});
}

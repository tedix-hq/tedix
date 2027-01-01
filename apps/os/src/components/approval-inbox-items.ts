import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { SKILL_TOOL_CALL_KIND } from "@tedix/api-contract/schemas/mcp-governance";
import {
	approvalDecision,
	isDraftPreviewCall,
} from "@tedix/api-contract/utils/approval-decision";
import { isUrgentRuntimeApproval } from "@tedix/api-contract/utils/deck-ask";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { isExternalAgentEnrollment } from "@tedix/api-contract/utils/owner-tool-execution";
import { type ApprovalInput, approvalInputs } from "@/lib/approval-inputs";
import {
	appLabel,
	plainActionTitle,
	plainApprovalDetail,
	plainApprovalTitle,
	stripGatewayContext,
	stripRawUuids,
	withApprovalTarget,
} from "@/lib/approval-titles";
import {
	MCP_TOOL_CALL,
	type McpApprovalContext,
	mcpApprovalContext,
	payloadText,
} from "@/lib/mcp-approval-context";
import type { ApprovalCardData } from "./chat-approval-data";
import {
	machineApprovalData,
	redactMachineApproval,
} from "./machine-approval-review";

type ChipTone = "secondary" | "warning" | "error";

/** One decision waiting on a person, whichever plane it belongs to. */
export type ApprovalListItem = {
	key: string;
	title: string;
	kind: string;
	tedi: { id: string; name: string } | null;
	/** The app the action would touch, when the request names one. */
	where: string | null;
	requestedAt: string | null;
	expiresAt: string | null;
	urgent?: boolean;
	approvalBlocker?: string;
	/** The reader asked for this and may take it back. */
	canWithdraw?: boolean;
	chip: { label: string; tone: ChipTone };
	/** The exact inputs that matter, as short "Label: value" parts. */
	details: string[];
	/** Every readable input in full, for the card a person decides on. */
	inputs?: ApprovalInput[];
	/** Some inputs are too structured to list and are only in the details. */
	inputsOmitted?: boolean;
	/** Plain-language consequence copy. */
	what: string;
	/** What a person cannot take back afterwards; absent when not known. */
	noUndo?: string;
	ifApproved: string;
	ifRejected: string;
	recommendation: "approved" | "rejected";
	recommendationReason: string;
	/** What happens next once a person approves, for the confirmation line. */
	afterApprove: string;
	technical: string | null;
	/** The exact stored request, for the technical details disclosure. */
	raw: unknown;
	conversationId: string | null;
	/** The runtime action type; null for Home holds. */
	actionType: string | null;
	mcpReview?: McpApprovalContext;
	target:
		| { plane: "home"; runId: string }
		| { plane: "runtime"; approvalId: string };
	/**
	 * A Home decision is being recorded ("recording": only a refresh helps) or
	 * a cut-off resolver recorded one ("finish": only that decision is
	 * accepted). Null when Approve and Reject both work.
	 */
	resolution: NonNullable<ApprovalCardData["resolution"]> | null;
};

const RESERVED_CLASS_LABELS: Record<string, string> = {
	money: "Money",
	external_message: "Sends messages",
	public_publish: "Publishes",
	credentials: "Credentials",
	legal: "Legal",
	deletion: "Deletes data",
	delete_data: "Deletes data",
	access_change: "Access change",
	access_control: "Access change",
	production_settings: "Production settings",
};

/** The hold reason as a short chip: what kind of risk made Home stop. */
function delegationHoldChip(reason: string | null | undefined): {
	label: string;
	tone: ChipTone;
} {
	const reserved = reason?.match(/^human-reserved:\s*(.+)$/);
	if (reserved?.[1]) {
		const classes = reserved[1].split(/\s*,\s*/).filter(Boolean);
		const first = classes[0] ?? "";
		const label =
			RESERVED_CLASS_LABELS[first] ??
			first.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
		return {
			label: classes.length > 1 ? `${label} +${classes.length - 1}` : label,
			tone: "warning",
		};
	}
	if (reason && /\bhigh risk\b/i.test(reason))
		return { label: "High risk", tone: "error" };
	return { label: "Needs you", tone: "secondary" };
}

const RUNTIME_INTENT_CHIPS: Record<string, { label: string; tone: ChipTone }> =
	{
		tool_write: { label: "Change", tone: "warning" },
		browser_takeover: { label: "Sign-in", tone: "secondary" },
		workstation_attach: { label: "Workstation", tone: "secondary" },
		runtime_permission: { label: "Permission", tone: "warning" },
	};

export function homeApprovalItem(approval: ApprovalCardData): ApprovalListItem {
	const decision = approvalDecision({
		actionType: "home_request",
		review: { intent: "home_request" },
	});
	const name = approval.tediName ?? null;
	return {
		key: approval.approvalId,
		title: plainApprovalTitle(approval.requestPreview ?? approval.summary),
		kind: approval.approvalId.startsWith("home-delegation:")
			? "Delegation"
			: "Home request",
		tedi: name ? { id: approval.tediId ?? name, name } : null,
		where: approval.appSlug ? appLabel(approval.appSlug) : null,
		requestedAt: approval.requestedAt ?? null,
		expiresAt: approval.expiresAt ?? null,
		chip: delegationHoldChip(approval.detail),
		details: [],
		what: decision.what,
		ifApproved: decision.ifApproved,
		ifRejected: decision.ifRejected,
		recommendation: decision.recommendation,
		recommendationReason: decision.reason,
		afterApprove: "You approved the next step in Home.",
		technical: approval.detail ?? null,
		raw: approval.args ?? null,
		conversationId: null,
		actionType: null,
		target: { plane: "home", runId: approval.runId },
		resolution: approval.resolution ?? null,
	};
}

export function runtimeApprovalItem(
	approval: ApprovalRequest,
	tediNames: Record<string, string>,
): ApprovalListItem {
	const decision = approvalDecision(approval);
	const payload = approval.payload as Record<string, unknown>;
	const toolCall = approval.actionType === MCP_TOOL_CALL;
	const mcpReview = toolCall
		? mcpApprovalContext(payload, tediNames)
		: undefined;
	// For MCP calls the queue's tedi can be the approver's anchor.
	const tediId = toolCall ? mcpReview?.tediId : approval.tediId;
	const name = tediId ? tediNames[tediId] : undefined;
	const enrollment =
		toolCall &&
		isRecord(payload.target) &&
		isExternalAgentEnrollment(payload.target);
	const actionTitle = plainActionTitle(
		approval.review.summary || approval.description,
		approval.payload,
	);
	// "Create factory — name: X": the inputs after the dash are listed as
	// details, so the title keeps only the action.
	const plainDetails = decision.details
		.map(plainApprovalDetail)
		.filter((part): part is string => part !== null);
	const title = withApprovalTarget(
		plainDetails.length > 0
			? actionTitle.replace(/\s+—\s+.*$/, "")
			: actionTitle,
		payload,
	);
	const where = appLabel(payloadText(payload, "appSlug"));
	const { inputs, omitted } = approvalInputs(payload.args);
	// A connected app outside Tedix; Tedix keeps no copy it could put back.
	const outside =
		payload.kind === "mcp_tool_call" &&
		!isDraftPreviewCall(payload) &&
		isRecord(payload.target) &&
		(payload.target.transport === "mcp" ||
			payload.target.transport === "external");
	const cleanedWhat = stripRawUuids(stripGatewayContext(decision.what));
	return {
		key: approval.id,
		title,
		kind: enrollment ? "App setup" : "Action",
		tedi:
			tediId && name && !isRecord(payload.requestingAgent)
				? { id: tediId, name }
				: null,
		where,
		requestedAt: approval.createdAt,
		expiresAt: approval.expiresAt,
		urgent: isUrgentRuntimeApproval(approval),
		chip:
			payload.riskTier === "high"
				? { label: "High risk", tone: "error" }
				: (RUNTIME_INTENT_CHIPS[approval.review.intent] ?? {
						label: "Needs you",
						tone: "secondary",
					}),
		// A detail the title already states ("Create 1 Work item in X: "Task"")
		// is not repeated under it.
		details: plainDetails.filter(
			(part) => !title.includes(part.replace(/^[^:]+:\s*/, "")),
		),
		inputs,
		inputsOmitted: omitted,
		what: cleanedWhat ? `${cleanedWhat}.` : decision.what,
		noUndo: outside
			? `Tedix can't take this back once it has run in ${where ?? "the app"}.`
			: undefined,
		approvalBlocker: approval.approvalBlocker,
		canWithdraw: approval.canWithdraw,
		ifApproved: approval.approvalBlocker ?? decision.ifApproved,
		ifRejected: decision.ifRejected,
		recommendation: decision.recommendation,
		recommendationReason: decision.reason,
		afterApprove:
			payload.kind === "personal_connector_read"
				? "You allowed the agent to read this once."
				: enrollment
					? "You approved setup on this computer when it reconnects."
					: payload.kind === SKILL_TOOL_CALL_KIND
						? "You approved this step so the skill can continue."
						: payload.kind === "mcp_machine_tool_call"
							? "You approved a retry in the same computer session."
							: toolCall || approval.actionType === HOME_MACHINE_WRITE_ACTION
								? "You approved this action to run once."
								: payload.kind === "home_tool_write"
									? "You approved this change."
									: "You approved this request so the agent can continue.",
		technical: approval.description,
		raw: {
			description: approval.description,
			payload: machineApprovalData(approval.payload)
				? redactMachineApproval(approval.payload)
				: approval.payload,
			evidence: approval.review.evidenceRefs,
		},
		conversationId: payloadText(payload, "conversationId"),
		actionType: approval.actionType,
		mcpReview,
		target: { plane: "runtime", approvalId: approval.id },
		resolution: null,
	};
}

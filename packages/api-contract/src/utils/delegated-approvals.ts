import {
	HOLDS,
	namesOtherOrganization,
	type ActionClass,
} from "./approval-holds";
import { humanReservedActionClasses } from "./delegation-autonomy-policy";
import { isRecord } from "./is-record";
import { isExternalAgentEnrollment } from "./owner-tool-execution";
import { parseDeclaredToolClass } from "./tool-declared-class";
import { z } from "zod";
import {
	DecisionEffectSchema,
	ProtectedEffectSchema,
} from "../schemas/decision-effects";
import { DecisionKindSchema } from "../schemas/os-decision-deck";
import { laneHoldDecision } from "./lane-hold-decision";

/** Intrinsic classes of finite internal adapters, never supplied by card prose. */
const INTERNAL_EFFECTS = new Set([
	"create_owner_task",
	"accept_work",
	"record_adr",
	"record_review",
	"file_request",
	"restart_work",
]);

/** Only a reviewed class with an organization-bounded effect is delegatable. */
export function delegatedClassAllowed(input: {
	actionClass: ActionClass;
	declaredClass: unknown;
}): boolean {
	const declared = parseDeclaredToolClass(input.declaredClass);
	return Boolean(
		declared &&
		HOLDS[input.actionClass].auto === "run" &&
		["read", "change"].includes(input.actionClass) &&
		((input.actionClass === "read" &&
			declared.writeCapability === "read" &&
			declared.riskTier === "read") ||
			(input.actionClass === "change" &&
				declared.writeCapability === "write" &&
				declared.riskTier === "bounded_write")) &&
		["none", "single_resource", "tenant"].includes(declared.blastRadius),
	);
}

/** The rule that decides who may review an agent's exact gateway call. */
export type OwnerToolCallDelegationRule = {
	eligible: boolean;
	rule: string;
	source: string;
	reason: string;
};

const ownerReview = (
	rule: string,
	source: string,
	reason: string,
): OwnerToolCallDelegationRule => ({ eligible: false, rule, source, reason });

/**
 * Only an agent's reversible internal Tedix write may go to a standing
 * delegate. Reads the stored or live call, never its description.
 */
export function ownerToolCallDelegationRule(
	payload: Record<string, unknown>,
	organizationId: string,
): OwnerToolCallDelegationRule {
	const target = isRecord(payload.target) ? payload.target : {};
	if (
		payload.kind !== "mcp_tool_call" ||
		!isRecord(payload.requestingAgent) ||
		typeof payload.approverUserId !== "string" ||
		typeof payload.requestingAttemptId !== "string"
	)
		return ownerReview(
			"not_agent_call",
			"approval request",
			"Only an agent's exact call under an admitted Work Attempt can use standing delegation.",
		);
	if (target.sensitiveDataEgress !== undefined)
		return ownerReview(
			"sensitive_data_egress",
			"sensitive-data lock",
			"This call sends data out after the run read sensitive data.",
		);
	if (target.transport !== "rpc")
		return ownerReview(
			"external_connection",
			"tool transport",
			"This call uses a connected account outside Tedix.",
		);
	if (isExternalAgentEnrollment(target))
		return ownerReview(
			"identity",
			"tool endpoint",
			"This call creates an agent identity and credential.",
		);
	if (target.requiredRole !== undefined)
		return ownerReview(
			"privileged_role",
			"tool policy requiredRole",
			"Only an owner or admin may run this tool.",
		);
	if (target.tenantPolicyBinding !== undefined)
		return ownerReview(
			"organization_policy_ask",
			"organization tool policy",
			"An organization tool policy asks a person to review this call.",
		);
	if (typeof target.workspaceId === "string")
		return ownerReview(
			"workspace_connection",
			"workspace connection",
			"This call uses a workspace's linked account.",
		);
	const declared = parseDeclaredToolClass(payload.declaredClass);
	if (!declared)
		return ownerReview(
			"undeclared_class",
			"tool declaration",
			"The tool does not declare a write class and risk tier.",
		);
	if (declared.writeCapability === "destructive")
		return ownerReview(
			"destructive",
			"tool declaration",
			"The tool is declared destructive.",
		);
	if (
		!delegatedClassAllowed({ actionClass: "change", declaredClass: declared })
	)
		return ownerReview(
			`declared_${declared.riskTier}_${declared.blastRadius}`,
			"tool declaration",
			`The tool is declared ${declared.riskTier.replaceAll("_", " ")} with ${declared.blastRadius.replaceAll("_", " ")} reach, not a reversible internal write.`,
		);
	const reserved = humanReservedActionClasses(
		`${typeof payload.toolId === "string" ? payload.toolId : ""} ${typeof target.endpoint === "string" ? target.endpoint : ""}`
			.replace(/([a-z])([A-Z])/g, "$1 $2")
			.replace(/[_/.-]+/g, " "),
	);
	if (reserved.length)
		return ownerReview(
			`human_reserved_${reserved[0]}`,
			"critical actions list",
			`The tool names an action people always decide (${reserved.join(", ")}).`,
		);
	if (
		namesOtherOrganization(
			[payload.args, target],
			organizationId,
			// Standing delegation must inspect the entire stored call.
			Infinity,
		)
	)
		return ownerReview(
			"other_organization",
			"call arguments",
			"The call names another organization.",
		);
	return {
		eligible: true,
		rule: "reversible_internal_write",
		source: "tool declaration",
		reason:
			"The tool is declared a bounded write inside this organization, so the owner's standing delegate may decide it.",
	};
}

const StructuralDecisionSchema = z.object({
	kind: DecisionKindSchema,
	protectedEffects: z.array(ProtectedEffectSchema).default([]),
	options: z
		.array(
			z.object({
				id: z.string(),
				intent: z.enum(["approve", "reject", "later", "change"]),
				effect: DecisionEffectSchema.optional(),
			}),
		)
		.refine(
			(options) =>
				new Set(options.map((option) => option.id)).size === options.length,
		),
});

/** Card effects are classified from the finite adapter, not title or reasoning. */
export function delegatedCardAllowed(
	request: {
		subject: string;
		prompt: string;
		workItemId?: string | null;
		metadata: Record<string, unknown>;
	},
	cardAction?: string,
): boolean {
	const m = request.metadata;
	if (
		m.approvalOperation !== undefined ||
		m.localImport ||
		m.schema === "tedix.outbound.v1" ||
		m.protected === true ||
		(m.protectedEffects !== undefined &&
			(!Array.isArray(m.protectedEffects) || m.protectedEffects.length > 0))
	)
		return false;
	const structuralRequest = {
		...request,
		subject: "Decision",
		prompt: "Decision",
	};
	const decision = StructuralDecisionSchema.safeParse(
		m.decisionDeck ?? laneHoldDecision(structuralRequest),
	);
	if (
		!decision.success ||
		decision.data.protectedEffects.length ||
		decision.data.kind === "outbound"
	)
		return false;
	const options = decision.data.options;
	const eligible = (kind: string) => INTERNAL_EFFECTS.has(kind);
	// A mixed runner card may offer both Retry and an irreversible Close.
	// Routing it for triage never authorizes its irreversible alternative.
	if (cardAction === undefined)
		return options.some(
			(option) => option.effect && eligible(option.effect.kind),
		);
	const selected = options.find((option) => option.id === cardAction);
	return Boolean(
		selected &&
		(selected.effect
			? eligible(selected.effect.kind)
			: selected.intent === "reject") &&
		options.some((option) => option.effect && eligible(option.effect.kind)),
	);
}

import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	parseToolPolicyMetadata,
	TEDIX_TOOL_POLICY_META_KEY,
	ToolActionTypeSchema,
	type ToolBlastRadius,
	type ToolOperationalRiskTier,
	type ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	IMPACT_CHOICES,
	impactFor,
	type ImpactValue,
} from "./app-tool-safety-impact";

/** The tier and reach stored on the tool, when they form a valid write pair. */
function storedImpact(tool: AppTool): ImpactValue | null {
	const policy = parseToolPolicyMetadata(tool.meta);
	if (!policy?.riskTier || !policy.blastRadius) return null;
	const value = `${policy.riskTier}:${policy.blastRadius}`;
	return IMPACT_CHOICES.some((choice) => choice.value === value)
		? (value as ImpactValue)
		: null;
}

export interface SafetyDraft {
	writeCapability: ToolWriteCapability | null;
	impact: ImpactValue | null;
	actionType: string;
	sensitiveData: boolean;
	publicEgress: boolean;
}

export function draftFromTool(tool: AppTool): SafetyDraft {
	const writeCapability = tool.writeCapability ?? null;
	return {
		writeCapability,
		impact: impactFor(writeCapability, storedImpact(tool)),
		actionType: tool.actionType ?? "",
		sensitiveData: tool.sensitiveData === true,
		publicEgress: tool.publicEgress === true,
	};
}

/** Why the draft cannot be saved yet, or null when it can. */
export function draftProblem(draft: SafetyDraft): string | null {
	if (!draft.writeCapability) return "Choose what the tool does.";
	if (draft.writeCapability !== "read" && !draft.impact)
		return "Choose how far one call can reach.";
	const actionType = draft.actionType.trim();
	if (actionType && !ToolActionTypeSchema.safeParse(actionType).success)
		return "Write the action type in lowercase words joined by underscores, for example comment_on_issue.";
	return null;
}

/**
 * Build the safety fields sent when creating or updating a tool. The class and
 * tier travel together so the server can validate and declare the tool. Keep
 * other metadata and policy fields; the server sets `declared`.
 */
export function safetyUpdateInput(
	tool: Pick<AppTool, "meta">,
	draft: SafetyDraft,
) {
	const writeCapability = draft.writeCapability ?? "read";
	const [riskTier, blastRadius] =
		writeCapability === "read" || !draft.impact
			? (["read", "none"] as const)
			: (draft.impact.split(":") as [ToolOperationalRiskTier, ToolBlastRadius]);
	const meta: Record<string, JsonValue> = { ...(tool.meta ?? {}) };
	const rawPolicy = meta[TEDIX_TOOL_POLICY_META_KEY];
	const {
		declared: _declared,
		writeCapability: _wire,
		...policy
	} = rawPolicy && typeof rawPolicy === "object" && !Array.isArray(rawPolicy)
		? rawPolicy
		: {};
	meta[TEDIX_TOOL_POLICY_META_KEY] = { ...policy, riskTier, blastRadius };
	const actionType = draft.actionType.trim();
	return {
		writeCapability,
		meta,
		actionType: actionType || null,
		sensitiveData: draft.sensitiveData,
		publicEgress: draft.publicEgress,
	};
}

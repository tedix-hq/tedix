import { decideAutonomousAction } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import {
	decideKernelWriteApproval,
	platformAutonomousOperation,
	type KernelGovernancePolicy,
} from "@tedix/api-contract/utils/kernel-write-approval";
import { organizationApprovalRisk } from "./organization-approval-policy";
import {
	declaredAutoApproval,
	parseDeclaredToolClass,
} from "./tool-declared-class";

export interface AutoApprovalDecision {
	autoApprove: boolean;
	reason: string;
	source?: "policy" | "session" | null;
	ruleId?: string;
}

export interface StandingApprovalRule {
	id: string;
	organizationId: string;
	actionKind: string;
	toolSlug: string | null;
	verb: string | null;
	enabled: boolean;
	decision: string;
}

type AutoApprovalInput =
	| ({ kind: "autonomy" } & Parameters<typeof decideAutonomousAction>[0])
	| ({ kind: "kernel_write" } & Parameters<typeof decideKernelWriteApproval>[0])
	| {
			kind: "standing_rule";
			organizationId: string;
			actionType: string;
			payloadKind: unknown;
			riskTier: unknown;
			declaredClass: unknown;
			toolSlug: string | null;
			verb: string | null;
			forbiddenName: boolean;
			rules: readonly StandingApprovalRule[];
	  }
	| {
			kind: "learned_class";
			classId: string;
			autoApproveClasses: readonly string[];
			ready: boolean;
	  }
	| { kind: "gateway"; ruleId: string; reason: string; eligible: boolean }
	| {
			kind: "platform";
			toolName: string;
			endpoint: string | null;
			policy: Pick<
				KernelGovernancePolicy,
				"platformAutonomy" | "autoApproval" | "autonomy"
			>;
			classId: string;
	  };

/** The sole automatic-approval decision. Adapters supply verified facts and persist its reason. */
export function decideAutoApproval(
	input: AutoApprovalInput & {
		sensitiveData?: "clear" | "latched" | "unavailable";
	},
): AutoApprovalDecision {
	if (input.sensitiveData && input.sensitiveData !== "clear")
		return {
			autoApprove: false,
			reason: `sensitive_data_latch:auto_approval${input.sensitiveData === "unavailable" ? "_unknown" : ""}`,
		};
	if (input.kind === "gateway")
		return {
			autoApprove: input.eligible,
			reason: input.reason,
			ruleId: input.ruleId,
		};
	if (input.kind === "learned_class")
		return {
			autoApprove:
				input.ready && input.autoApproveClasses.includes(input.classId),
			reason: `learned class ${input.classId}`,
			ruleId: `learned:${input.classId}`,
		};
	if (input.kind === "standing_rule") {
		const deny = { autoApprove: false, reason: "no eligible standing rule" };
		const declared = parseDeclaredToolClass(input.declaredClass);
		const riskTier = organizationApprovalRisk(input.riskTier);
		if (
			(declared && !declaredAutoApproval(declared).eligible) ||
			input.forbiddenName ||
			riskTier === "high" ||
			riskTier === "critical"
		)
			return deny;
		if (
			input.actionType === "home.tool_write" &&
			(riskTier !== "low" ||
				!input.toolSlug ||
				!input.verb ||
				!["home_tool_write", "repo_commit_write"].includes(
					String(input.payloadKind),
				))
		)
			return deny;
		const rule = input.rules.find(
			(rule) =>
				rule.enabled &&
				rule.decision === "approve" &&
				rule.organizationId === input.organizationId &&
				rule.actionKind === input.actionType &&
				(input.actionType !== "home.tool_write" ||
					Boolean(rule.toolSlug && rule.verb)) &&
				(rule.toolSlug == null || rule.toolSlug === input.toolSlug) &&
				(rule.verb == null || rule.verb === input.verb),
		);
		return rule
			? {
					autoApprove: true,
					reason: `auto-approved by rule ${rule.id}`,
					ruleId: rule.id,
				}
			: deny;
	}
	if (input.kind === "platform") {
		const operation = platformAutonomousOperation(
			input.toolName,
			input.endpoint,
			input.policy.autoApproval ?? null,
		);
		const ask = input.policy.autonomy?.askForClasses;
		return operation &&
			input.policy.platformAutonomy !== false &&
			!ask?.includes("*") &&
			!ask?.includes(input.classId)
			? {
					autoApprove: true,
					reason: `${operation.label} run without approval (platform default)`,
					ruleId: operation.id,
					source: "policy",
				}
			: { autoApprove: false, reason: "platform operation requires approval" };
	}
	if (input.kind === "autonomy") return decideAutonomousAction(input);
	const { autoResolve, source, reason } = decideKernelWriteApproval(input);
	return { autoApprove: autoResolve, source, reason };
}

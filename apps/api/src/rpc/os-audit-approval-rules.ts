import { osApprovalRulesContract } from "@tedix/api-contract/contracts/os-approval-rules";
import { fields, nestedId, type Fields } from "./os-audit-extract";
import {
	osAuditContract,
	type OsAuditFrame,
	type OsAuditRegistry,
} from "./os-audit";
import { optionalString } from "@tedix/worker-kit/text";

const AUDIT_MATCH_LIMIT = 50;

/** `[{approvalId, ruleId}]` from an approval-rule sweep result. */
function sweepMatches(frame: OsAuditFrame): Fields[] {
	const value = frame.output.ruleMatches;
	return Array.isArray(value) ? value.map(fields) : [];
}

export const OS_APPROVAL_RULES_AUDIT: OsAuditRegistry = {
	[osAuditContract]: osApprovalRulesContract,
	create: {
		action: "os.approval_rule.created",
		resourceType: "os_approval_rule",
		resourceId: ({ output }) => nestedId(output, "rule"),
		metadata: ({ output }) => ({
			actionKind: fields(output.rule).actionKind,
			decision: fields(output.rule).decision,
			enabled: fields(output.rule).enabled,
		}),
	},
	setEnabled: {
		action: "os.approval_rule.enabled_set",
		resourceType: "os_approval_rule",
		resourceId: ({ output }) => nestedId(output, "rule"),
		metadata: ({ input, output }) => ({
			enabled: input.enabled,
			actionKind: fields(output.rule).actionKind,
		}),
	},
	delete: {
		action: "os.approval_rule.deleted",
		resourceType: "os_approval_rule",
		resourceId: ({ input }) => optionalString(input.ruleId),
	},
	// One row per rule that actually auto-resolved something, so the sweep is
	// findable from the rule it was governed by. A sweep that matched nothing
	// changed nothing and writes nothing (the array form permits zero rows).
	apply: {
		action: "os.approval_rule.applied",
		resourceType: "os_approval_rule",
		resourceId: (frame) => [
			...new Set(
				sweepMatches(frame).flatMap((match) => {
					const ruleId = optionalString(match.ruleId);
					return ruleId ? [ruleId] : [];
				}),
			),
		],
		metadata: (frame, ruleId) => {
			const matches = sweepMatches(frame).filter(
				(match) => match.ruleId === ruleId,
			);
			return {
				resolved: frame.output.resolved,
				matchCount: matches.length,
				matches: matches.slice(0, AUDIT_MATCH_LIMIT),
			};
		},
	},
};

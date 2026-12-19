import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	WorkDashboardScopeSchema,
	WorkLeadTimeSchema,
} from "../schemas/os-work-dashboard";
import {
	GetAgentScorecardInputSchema,
	GetAgentScorecardResultSchema,
	GetAttemptOutcomeSummaryInputSchema,
	GetAttemptOutcomeSummaryResultSchema,
} from "../schemas/work-agent-metrics";
import {
	ListWorkAttemptProjectionInputSchema,
	ListWorkAttemptProjectionResultSchema,
	ListWorkRecoveryProjectionInputSchema,
	ListWorkRecoveryProjectionResultSchema,
} from "../schemas/work-factory-projections";
import {
	WorkItemVerificationInputSchema,
	WorkItemVerificationResultSchema,
	WorkVerificationOutcomesInputSchema,
	WorkVerificationOutcomesResultSchema,
} from "../schemas/work-item-verification";

export const workItemReportingProcedures = {
	getAgentScorecard: oc
		.route({
			method: "GET",
			path: "/factory/agent-scorecard",
			summary: "Compare tedi and runner activity over 24 hours",
			mcp: { tool: "get_agent_scorecard", scope: "mcp:work.read" },
		})
		.input(GetAgentScorecardInputSchema)
		.output(GetAgentScorecardResultSchema),

	getAttemptOutcomeSummary: oc
		.route({
			method: "GET",
			path: "/factory/attempt-outcomes",
			summary: "Outcome rate, cost and time per task kind and Attempt settings",
			mcp: { scope: "mcp:work.read" },
		})
		.input(GetAttemptOutcomeSummaryInputSchema)
		.output(GetAttemptOutcomeSummaryResultSchema),

	getVerificationOutcomes: oc
		.route({
			method: "GET",
			path: "/factory/verification-outcomes",
			summary:
				"Read Work verification, later outcomes and time waiting on people",
			mcp: { scope: "mcp:work.read" },
		})
		.input(WorkVerificationOutcomesInputSchema)
		.output(WorkVerificationOutcomesResultSchema),

	getItemVerificationOutcomes: oc
		.route({
			method: "GET",
			path: "/{id}/verification",
			summary: "Read a Work Item's Check verdict and later outcomes",
			mcp: {
				tool: "get_work_item_verification_outcomes",
				scope: "mcp:work.read",
			},
		})
		.input(WorkItemVerificationInputSchema)
		.output(WorkItemVerificationResultSchema),

	getLeadTime: oc
		.route({
			method: "GET",
			path: "/lead-time",
			summary: "Read median Work lead time for the last two seven-day periods",
			mcp: { scope: "mcp:work.read" },
		})
		.input(WorkDashboardScopeSchema)
		.output(WorkLeadTimeSchema),

	listAttemptProjection: oc
		.route({
			method: "GET",
			path: "/factory/attempts",
			summary: "List org-wide Work attempts",
			mcp: { scope: "mcp:work.read" },
		})
		.input(ListWorkAttemptProjectionInputSchema)
		.output(ListWorkAttemptProjectionResultSchema),

	listRecoveryProjection: oc
		.route({
			method: "GET",
			path: "/factory/recovery",
			summary: "List Work recovery signals",
			mcp: { workNamespaceReadOnly: true, scope: "mcp:work.read" },
		})
		.input(ListWorkRecoveryProjectionInputSchema)
		.output(ListWorkRecoveryProjectionResultSchema),
};

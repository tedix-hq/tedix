import {
	MUTATING,
	READ_ONLY,
	type TediToolSpec,
} from "./aggregate-tedis-shared";
import {
	ACTIVATE_SKILL_WORKFLOW_IMPROVEMENT_SCHEMA,
	APPLY_SKILL_PROPOSAL_SCHEMA,
	AUDIT_LOW_QUALITY_SKILLS_SCHEMA,
	AUDIT_SKILL_TOOL_COVERAGE_SCHEMA,
	GET_SKILL_PORTFOLIO_BALANCE_SCHEMA,
	INSPECT_SKILL_PROPOSAL_SCHEMA,
	INSPECT_SKILL_WORKFLOW_IMPROVEMENT_SCHEMA,
	LIST_PROMOTION_CANDIDATES_SCHEMA,
	MINE_SKILL_CANDIDATES_SCHEMA,
	PREVIEW_SKILL_SCHEMA,
	PROMOTE_SKILL_SCHEMA,
	PROPOSE_SKILL_SCHEMA,
	PROPOSE_SKILL_WORKFLOW_IMPROVEMENT_SCHEMA,
	QUARANTINE_SKILL_PROPOSAL_SCHEMA,
	REJECT_SKILL_PROPOSAL_SCHEMA,
	REPAIR_SKILL_SCHEMA,
	REQUEST_SKILL_DRAFT_PROMOTION_SCHEMA,
	REVISE_SKILL_PROPOSAL_SCHEMA,
	VALIDATE_SKILL_SCHEMA,
} from "./skill-read-schemas";

export const SKILL_WORKSHOP_TOOLS: TediToolSpec[] = [
	{
		name: "propose_skill_workflow_improvement",
		remoteName: "propose_skill_workflow_improvement",
		description:
			"Create a validated draft revision of a skill's automation (its scripts/workflow.ts file), grounded in an observed finished run. The tedi may test it but cannot activate it.",
		inputSchema: PROPOSE_SKILL_WORKFLOW_IMPROVEMENT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/proposeWorkflowImprovement",
		// Validates the full workflow source at write time — a large source can
		// exceed the silent 15s rpc default.
		timeout: 120000,
	},
	{
		name: "inspect_skill_workflow_improvement",
		remoteName: "inspect_skill_workflow_improvement",
		description:
			"Inspect a proposed automation improvement: where it came from, its validation, baseline drift, and what activation requires.",
		inputSchema: INSPECT_SKILL_WORKFLOW_IMPROVEMENT_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/inspectWorkflowImprovement",
	},
	{
		name: "activate_skill_workflow_improvement",
		remoteName: "activate_skill_workflow_improvement",
		description:
			"Activate an automation revision after a completed candidate run of this proposal reports passing correctness certification and the baseline is unchanged.",
		inputSchema: ACTIVATE_SKILL_WORKFLOW_IMPROVEMENT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/activateWorkflowImprovement",
	},
	{
		name: "request_skill_draft_promotion",
		remoteName: "request_skill_draft_promotion",
		description:
			"Ask organization owners to keep a flow draft as a skill. Needs at least three completed runs; opens one approval request with those runs as evidence, and a repeat call returns the same request.",
		inputSchema: REQUEST_SKILL_DRAFT_PROMOTION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/requestDraftPromotion",
	},
	{
		name: "propose_skill",
		remoteName: "propose_skill",
		description:
			"Create a tedi-scoped Skill Workshop proposal. Stored as draft until applied.",
		inputSchema: PROPOSE_SKILL_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/proposeWorkshop",
	},
	{
		name: "mine_skill_candidates",
		remoteName: "mine_skill_candidates",
		description:
			"Deterministically mine recurring successful tool-call routines from evidence-linked episodes into draft Skill Workshop proposals (never auto-applied).",
		inputSchema: MINE_SKILL_CANDIDATES_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/mineCandidates",
		// Mining scans a bounded evidence window and routinely exceeds the generic
		// 15s RPC deadline even when its indexed query completes successfully.
		timeout: 120000,
	},
	{
		name: "get_skill_portfolio_balance",
		remoteName: "get_skill_portfolio_balance",
		description:
			"Pace-layer distribution of the skill portfolio (innovation/differentiation/record) vs the ~75/20/5 healthy envelope, with a mechanical stagnation flag (all-innovation or all-record). Org-wide.",
		inputSchema: GET_SKILL_PORTFOLIO_BALANCE_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/portfolioBalance",
		// Org-wide read: injecting the selected tedi's id would silently drop
		// org-scoped skills (tediId NULL) from the distribution.
		includeTediIdParam: false,
	},
	{
		name: "inspect_skill_proposal",
		remoteName: "inspect_skill_proposal",
		description:
			"Inspect a Skill Workshop proposal without mutation, including validation and promotion blockers.",
		inputSchema: INSPECT_SKILL_PROPOSAL_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/inspectWorkshop",
	},
	{
		name: "revise_skill_proposal",
		remoteName: "revise_skill_proposal",
		description:
			"Revise a pending Skill Workshop proposal in place while keeping it draft.",
		inputSchema: REVISE_SKILL_PROPOSAL_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/reviseWorkshop",
	},
	{
		name: "apply_skill_proposal",
		remoteName: "apply_skill_proposal",
		description:
			"Disposer-separated: apply a general Skill Workshop proposal into the baseline org skill library. Passes for a human/operator API key, or for a tedi that is NOT the proposal's authoring identity; self-approval by the proposer is mechanically rejected.",
		inputSchema: APPLY_SKILL_PROPOSAL_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/applyWorkshop",
	},
	{
		name: "reject_skill_proposal",
		remoteName: "reject_skill_proposal",
		description:
			"Reject a Skill Workshop proposal and archive it with an explicit reason.",
		inputSchema: REJECT_SKILL_PROPOSAL_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/rejectWorkshop",
	},
	{
		name: "quarantine_skill_proposal",
		remoteName: "quarantine_skill_proposal",
		description:
			"Quarantine a risky Skill Workshop proposal by marking it stale with an explicit reason.",
		inputSchema: QUARANTINE_SKILL_PROPOSAL_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/quarantineWorkshop",
	},
	{
		name: "validate_skill",
		remoteName: "validate_skill",
		description: "Validate a draft skill without writing it.",
		inputSchema: VALIDATE_SKILL_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/validate",
	},
	{
		name: "preview_skill",
		remoteName: "preview_skill",
		description:
			"Preview rendered skill metadata, URI, index entry, and diagnostics without writing.",
		inputSchema: PREVIEW_SKILL_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/preview",
	},
	{
		name: "audit_skill_tool_coverage",
		remoteName: "audit_skill_tool_coverage",
		description:
			"Audit whether skills cover app tools, MCP tool metadata resolves, and read-only tools have outputSchema.",
		inputSchema: AUDIT_SKILL_TOOL_COVERAGE_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/auditToolCoverage",
	},
	{
		name: "audit_low_quality_skills",
		remoteName: "audit_low_quality_skills",
		description:
			"Audit low-quality or auto-crystallized skills. Defaults to this tedi's tedi-scoped working set; archive mode requires explicit input.",
		inputSchema: AUDIT_LOW_QUALITY_SKILLS_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/auditLowQuality",
	},
	{
		name: "repair_skill",
		remoteName: "repair_skill",
		description:
			"Repair one stored skill. Defaults to dryRun=true for non-mutating diagnostics.",
		inputSchema: REPAIR_SKILL_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/repair",
	},
	{
		name: "promote_skill",
		remoteName: "promote_skill",
		description:
			"Promote a tedi's skill into the organization's skill library. Applying needs a person's sign-in; their agent may use it. Defaults to dryRun=true.",
		inputSchema: PROMOTE_SKILL_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/promote",
	},
	{
		name: "list_promotion_candidates",
		remoteName: "list_promotion_candidates",
		description:
			"List tedi-scoped skill candidates for org-library promotion review.",
		inputSchema: LIST_PROMOTION_CANDIDATES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/listPromotionCandidates",
	},
];

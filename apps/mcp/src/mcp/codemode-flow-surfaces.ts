/**
 * One vocabulary for the skill-workflow lifecycle across canonical providers
 * and tedi-owned execution namespaces. Discovery collapses the equivalent tedi
 * mirrors onto these callables; flow.* uses the same registry to delegate.
 */
export const SKILL_WORKFLOW_SURFACES = {
	run: {
		canonicalCallable: "flow.run",
		tediTool: "run_skill_workflow",
	},
	status: {
		canonicalCallable: "skills.run_workflow_status",
		tediTool: "get_skill_workflow_status",
	},
	inspect: {
		canonicalCallable: "skills.inspect_skill_workflow_run",
		tediTool: "inspect_skill_workflow_run",
	},
	history: {
		canonicalCallable: "skills.run_workflow_history",
		tediTool: "list_skill_workflow_history",
	},
} as const;

export type SkillWorkflowSurface =
	(typeof SKILL_WORKFLOW_SURFACES)[keyof typeof SKILL_WORKFLOW_SURFACES];

export const SKILL_WORKFLOW_SURFACE_BY_TEDI_TOOL = new Map<
	string,
	SkillWorkflowSurface
>(
	Object.values(SKILL_WORKFLOW_SURFACES).map((surface) => [
		surface.tediTool,
		surface,
	]),
);

export const WATCH_START_TOOL = "start_work_item_watch";
export const WATCH_CANCEL_TOOL = "cancel_skill_workflow";
export const PROMOTE_TOOL = "request_skill_draft_promotion";
/** Contract-named run tools on an organization's admin surface. */
export const ADMIN_SURFACE_RUN_TOOLS: Record<string, string> = {
	get_skill_workflow_status: "run_workflow_status",
	cancel_skill_workflow: "run_workflow_cancel",
};

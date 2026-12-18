import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkContext } from "./work";
import { withSession } from "./work-identity";
import { parseLedgerCursor } from "./work-ledger-queries";
import { projectArg, workLimit } from "./work-list-filters";

export interface StructuredFactoryVerb {
	tool: string;
	namespace?: "projects" | "work" | "tedis" | "skills";
	write: boolean;
	pathField?: string;
	example?: string;
	defaultInput?: (ctx: WorkContext) => Record<string, unknown>;
	transform?: (
		input: Record<string, unknown>,
		ctx: WorkContext,
	) => Record<string, unknown>;
}

function cappedWorkLimit(
	ctx: WorkContext,
	verb: string,
	fallback: number,
	maximum: number,
): number {
	const limit = workLimit(ctx, verb, fallback);
	if (limit <= maximum) return limit;
	console.error(
		`work ${verb} returns at most ${maximum} rows; using --limit ${maximum} instead of ${limit}.`,
	);
	return maximum;
}

function localTediFilter(input: Record<string, unknown>) {
	const ids = Array.isArray(input.executor) ? input.executor : [input.executor];
	return ids.includes("tedi")
		? { ...input, executorType: "external_agent" }
		: input;
}

export const STRUCTURED_FACTORY_VERBS: Record<string, StructuredFactoryVerb> = {
	wait: {
		tool: "wait_work_item",
		write: false,
		pathField: "id",
		defaultInput: () => ({}),
	},
	edit: {
		tool: "update_work_item_specification",
		write: true,
		pathField: "id",
	},
	list: {
		tool: "list_work_items",
		write: false,
		transform: localTediFilter,
	},
	get: {
		tool: "get_work_items_by_id",
		write: false,
		pathField: "id",
		defaultInput: () => ({}),
	},
	attempts: {
		tool: "list_work_item_attempts",
		write: false,
		pathField: "id",
	},
	"attempts-projection": {
		tool: "list_work_attempt_cli_rows",
		write: false,
	},
	"readiness-projection": {
		tool: "list_work_queue_readiness",
		write: false,
		defaultInput: (ctx) => ({
			limit: cappedWorkLimit(ctx, "readiness-projection", 25, 50),
		}),
	},
	recovery: {
		tool: "list_recovery_projection",
		write: false,
		defaultInput: () => ({}),
		transform: (input, ctx) => ({
			...input,
			...projectArg(ctx.work.project),
			limit:
				ctx.work.limit === undefined
					? (input.limit ?? 50)
					: workLimit(ctx, "recovery", 50),
			...(ctx.work.cursor !== undefined
				? { cursor: parseLedgerCursor("recovery", ctx.work.cursor) }
				: {}),
		}),
	},
	events: {
		tool: "list_work_item_events",
		write: false,
		pathField: "id",
	},
	"agent-turn-triage": {
		tool: "triage_agent_turn",
		namespace: "tedis",
		write: false,
	},
	"choose-tool": {
		tool: "choose_work_tool",
		namespace: "tedis",
		write: false,
	},
	"agent-reply-label": {
		tool: "label_agent_reply",
		namespace: "tedis",
		write: false,
	},
	"agent-reply-draft-request": {
		tool: "request_agent_reply_draft",
		namespace: "tedis",
		write: true,
	},
	"agent-session-report": {
		tool: "report_work_agent_session_status",
		write: true,
	},
	"provider-credential": {
		tool: "issue_work_attempt_provider_credential",
		write: true,
		pathField: "id",
	},
	"runner-health-list": {
		tool: "list_dispatcher_health",
		namespace: "tedis",
		write: false,
	},
	"runner-policy-get": {
		tool: "get_runner_policy",
		namespace: "tedis",
		write: false,
		defaultInput: () => ({}),
	},
	"runner-policy-history": {
		tool: "list_runner_policy_revisions",
		namespace: "tedis",
		write: false,
		defaultInput: () => ({}),
	},
	"runner-policy-set": {
		tool: "set_runner_policy",
		namespace: "tedis",
		write: true,
		example: "tedix work runner-policy-set --input @runner-policy.json",
	},
	"runner-rules": {
		tool: "get_runner_rules",
		namespace: "tedis",
		write: false,
	},
	"runner-rules-skill": {
		tool: "get_skills_for_mcp",
		namespace: "skills",
		write: false,
	},
	"runner-health-record": {
		tool: "report_dispatcher_health",
		namespace: "tedis",
		write: true,
	},
	"epic-get": {
		tool: "get_work_case",
		write: false,
		pathField: "caseId",
		defaultInput: () => ({}),
	},
	"epic-create": { tool: "create_work_case", write: true },
	"epic-stage": { tool: "update_work_case", write: true, pathField: "caseId" },
	"epic-close": {
		tool: "update_work_case",
		write: true,
		pathField: "caseId",
		transform: (input) => ({ ...input, stage: "closed" }),
	},
	"epic-attach": {
		tool: "attach_work_case_item",
		write: true,
		pathField: "caseId",
	},
	"epic-detach": {
		tool: "detach_work_case_item",
		write: true,
		pathField: "caseId",
	},
	"approval-list": {
		tool: "list_work_approvals",
		write: false,
		defaultInput: (ctx) => ({ limit: workLimit(ctx, "approval-list", 50) }),
	},
	"approval-audit-list": {
		tool: "list_work_approval_audit",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "approval-audit-list", 50),
		}),
	},
	"approval-propose": { tool: "propose_work_approval", write: true },
	"approval-decide": {
		tool: "decide_work_approval",
		write: true,
		pathField: "proposalId",
	},
	"interaction-list": {
		tool: "list_work_interaction_cli_rows",
		write: false,
		defaultInput: (ctx) => ({
			limit: cappedWorkLimit(ctx, "interaction-list", 5, 5),
		}),
	},
	"interaction-audit-list": {
		tool: "list_work_interaction_audit",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "interaction-audit-list", 50),
		}),
	},
	"interaction-outbox-list": {
		tool: "list_work_interaction_outbox",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "interaction-outbox-list", 50),
		}),
	},
	"interaction-get": {
		tool: "get_work_interaction",
		write: false,
		pathField: "requestId",
		defaultInput: () => ({}),
	},
	"interaction-create": {
		tool: "create_work_interaction",
		write: true,
		transform: (input, ctx) => withSession(ctx, input),
	},
	"interaction-respond": {
		tool: "respond_work_interaction",
		write: true,
		pathField: "requestId",
		// --no-deliver: response metadata.delivery="none" (a closure the
		// asking session need not see; never listed as undelivered).
		transform: (input, ctx) =>
			ctx.work.noDeliver
				? {
						...input,
						metadata: {
							...(isRecord(input.metadata) ? input.metadata : {}),
							delivery: "none",
						},
					}
				: input,
	},
	"interaction-cancel": {
		tool: "cancel_work_interaction",
		write: true,
		pathField: "requestId",
		transform: (input, ctx) => ({
			...input,
			confirmDestructive: true,
			reason:
				ctx.work.reason?.trim() || "User requested work interaction-cancel",
		}),
	},
	"interaction-undelivered": {
		tool: "list_undelivered_work_interaction_responses",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "interaction-undelivered", 50),
		}),
	},
	"interaction-ack": { tool: "ack_work_interaction_delivery", write: true },
	"interaction-draft-delivered": {
		tool: "record_reply_draft_delivery",
		write: true,
		pathField: "requestId",
	},
	"admission-get": {
		tool: "get_work_admission_specification",
		write: false,
		pathField: "id",
		defaultInput: () => ({}),
	},
	"admission-replace": {
		tool: "replace_work_admission_specification",
		write: true,
		pathField: "id",
	},
	"attempt-grant": {
		tool: "grant_work_lane_attempt",
		write: true,
		pathField: "id",
	},
	"resource-list": {
		tool: "list_work_resource_pools",
		write: false,
		defaultInput: (ctx) => ({ limit: workLimit(ctx, "resource-list", 50) }),
	},
	"resource-put": { tool: "put_work_resource_pool", write: true },
	"budget-list": {
		tool: "list_work_budget_envelopes",
		write: false,
		defaultInput: (ctx) => ({ limit: workLimit(ctx, "budget-list", 50) }),
	},
	"budget-put": { tool: "put_work_budget_envelope", write: true },
	fleet: {
		tool: "get_work_fleet_control_tower",
		write: false,
		defaultInput: () => ({}),
	},
	clusters: {
		tool: "plan_work_execution_clusters",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "clusters", 100),
			candidateLimit: 10,
			maxParallelism: 8,
		}),
	},
	scheduler: {
		tool: "list_ready_work",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "scheduler", 20),
			candidateLimit: 200,
		}),
	},
};

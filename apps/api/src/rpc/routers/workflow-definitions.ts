import { dynamicSkillDefinitionId } from "@tedix/api-contract/constants/workflow-definition-keys";
import type {
	WorkflowDefinition,
	WorkflowType,
} from "@tedix/api-contract/contracts/workflows";
import { mergedPlatformNamespace } from "@tedix/api-contract/utils/platform-namespaces";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { listExecutableSkillWorkflowsForOrg } from "@tedix/db/queries/cognitive/skill-inventory";
import type { BaseContext } from "../orpc";
import { requireOrgId } from "../org-scope";

type WorkflowStatusBinding = {
	get(id: string): Promise<{
		status(): Promise<{ status: string; output?: unknown }>;
	}>;
};

type StaticWorkflowDefinition = Extract<
	WorkflowDefinition,
	{ kind: "static_platform" }
>;

function staticWorkflowDefinition(input: {
	workflowType: WorkflowType;
	title: string;
	description: string;
	binding: string;
	entrypoint: string;
	triggers: string[];
	lifecycleState?: "active" | "dormant";
}): StaticWorkflowDefinition {
	return {
		id: `static:${input.workflowType}`,
		kind: "static_platform",
		scope: "platform",
		ownerKind: "platform",
		sourceKind: "deployed_entrypoint",
		engine: "cloudflare_workflows",
		workflowType: input.workflowType,
		title: input.title,
		description: input.description,
		binding: input.binding,
		entrypoint: input.entrypoint,
		triggers: input.triggers,
		lifecycleState: input.lifecycleState ?? "active",
		operatorSurface: {
			namespace: mergedPlatformNamespace("workflows") as "skills",
			runTool: null,
			statusTool: "get_workflow_status",
			historyTool: "list_workflow_runs",
			revisionsTool: null,
			mutationMode: "deploy_main",
			mutationTool: null,
		},
	};
}

/** One canonical inventory drives both definition discovery and status lookup. */
export const STATIC_WORKFLOW_DEFINITIONS: readonly StaticWorkflowDefinition[] =
	[
		staticWorkflowDefinition({
			workflowType: "mcp_eval",
			title: "MCP evaluation",
			description: "Asynchronous model-powered MCP routing evaluation.",
			binding: "MCP_EVAL_WORKFLOW",
			entrypoint: "McpEvalWorkflow",
			triggers: ["operator"],
		}),
		staticWorkflowDefinition({
			workflowType: "tool_schema_sync",
			title: "Tool schema sync",
			description: "Regenerates app tool schemas from source contracts.",
			binding: "TOOL_SCHEMA_SYNC_WORKFLOW",
			entrypoint: "ToolSchemaSyncWorkflow",
			triggers: ["deploy", "operator"],
		}),
		staticWorkflowDefinition({
			workflowType: "openapi_sync",
			title: "OpenAPI sync",
			description: "Refreshes generated REST tools and catalog snapshots.",
			binding: "OPENAPI_SYNC_WORKFLOW",
			entrypoint: "OpenApiSyncWorkflow",
			triggers: ["cron", "operator"],
		}),
		staticWorkflowDefinition({
			workflowType: "catalog_sync",
			title: "Catalog sync",
			description: "Synchronizes catalog sources and supplemental registries.",
			binding: "CATALOG_SYNC_WORKFLOW",
			entrypoint: "CatalogSyncWorkflow",
			triggers: ["cron", "api"],
		}),
		staticWorkflowDefinition({
			workflowType: "catalog_integrity",
			title: "Catalog integrity",
			description: "Audits and safely repairs catalog integrity.",
			binding: "CATALOG_INTEGRITY_WORKFLOW",
			entrypoint: "CatalogIntegrityWorkflow",
			triggers: ["cron", "operator"],
		}),
		staticWorkflowDefinition({
			workflowType: "catalog_drift",
			title: "Catalog drift",
			description: "Detects upstream catalog drift and gates synchronization.",
			binding: "CATALOG_DRIFT_WORKFLOW",
			entrypoint: "CatalogDriftWorkflow",
			triggers: ["cron", "operator"],
		}),
		staticWorkflowDefinition({
			workflowType: "mcp_scan",
			title: "MCP scan",
			description: "Scans MCP endpoint health and schemas.",
			binding: "MCP_SCAN_WORKFLOW",
			entrypoint: "McpScanWorkflow",
			triggers: ["cron"],
		}),
		staticWorkflowDefinition({
			workflowType: "tool_test",
			title: "MCP tool test",
			description: "Validates tool execution after catalog scans.",
			binding: "TOOL_TEST_WORKFLOW",
			entrypoint: "McpToolTestWorkflow",
			triggers: ["cron"],
		}),
		staticWorkflowDefinition({
			workflowType: "tedi_mcp_access_health",
			title: "Tedi MCP access health",
			description: "Detects and optionally repairs tedi MCP assignment drift.",
			binding: "TEDI_MCP_ACCESS_HEALTH_WORKFLOW",
			entrypoint: "TediMcpAccessHealthWorkflow",
			triggers: ["cron", "operator"],
		}),
		staticWorkflowDefinition({
			workflowType: "memory_reflection",
			title: "Memory reflection",
			description: "Runs memory reflection, decay, and edge discovery.",
			binding: "MEMORY_REFLECTION_WORKFLOW",
			entrypoint: "MemoryReflectionWorkflow",
			triggers: ["cron"],
		}),
		staticWorkflowDefinition({
			workflowType: "graph_projection",
			title: "Graph projection drain",
			description:
				"Drains the ordered D1 graph outbox, cleans prior generations, and certifies Neo4j readiness.",
			binding: "GRAPH_PROJECTION_DRAIN_WORKFLOW",
			entrypoint: "GraphProjectionDrainWorkflow",
			triggers: ["cron", "operator"],
		}),
		staticWorkflowDefinition({
			workflowType: "graph_gds_refresh",
			title: "Graph GDS refresh",
			description:
				"Durably refreshes Neo4j GDS properties and stamps the exact D1 projection epoch and watermark.",
			binding: "GRAPH_GDS_REFRESH_WORKFLOW",
			entrypoint: "GraphGdsRefreshWorkflow",
			triggers: ["operator", "mcp"],
		}),
		staticWorkflowDefinition({
			workflowType: "approval",
			title: "Approval",
			description: "Processes durable human approval queues.",
			binding: "APPROVAL_WORKFLOW",
			entrypoint: "ApprovalWorkflow",
			triggers: ["api"],
		}),
		staticWorkflowDefinition({
			workflowType: "content_sync",
			title: "Content sync",
			description: "Synchronizes content across configured sources.",
			binding: "CONTENT_SYNC_WORKFLOW",
			entrypoint: "ContentSyncWorkflow",
			triggers: ["api", "internal"],
		}),
		staticWorkflowDefinition({
			workflowType: "content_ingestion",
			title: "Content ingestion",
			description: "Ingests URL, sitemap, RSS, and PDF sources.",
			binding: "CONTENT_INGESTION_WORKFLOW",
			entrypoint: "ContentIngestionWorkflow",
			triggers: ["api", "internal"],
		}),
		staticWorkflowDefinition({
			workflowType: "goal_loop",
			title: "Kernel goal loop",
			description: "Runs the governed durable Home goal loop.",
			binding: "KERNEL_GOAL_LOOP_WORKFLOW",
			entrypoint: "KernelGoalLoopWorkflow",
			triggers: ["home", "operator"],
		}),
	];

export function workflowStatusBinding(
	env: CloudflareEnv,
	bindingName: string,
): WorkflowStatusBinding | undefined {
	const binding: unknown = Reflect.get(env, bindingName);
	return isWorkflowStatusBinding(binding) ? binding : undefined;
}

function isWorkflowStatusBinding(
	binding: unknown,
): binding is WorkflowStatusBinding {
	return (
		typeof binding === "object" &&
		binding !== null &&
		"get" in binding &&
		typeof binding.get === "function"
	);
}

export function workflowStatusBindings(env: CloudflareEnv): Array<{
	type: WorkflowType;
	binding: WorkflowStatusBinding | undefined;
}> {
	return STATIC_WORKFLOW_DEFINITIONS.map((definition) => ({
		type: definition.workflowType,
		binding: workflowStatusBinding(env, definition.binding),
	}));
}

export type WorkflowDefinitionsInput = {
	kind?: "static_platform" | "dynamic_skill";
	lifecycleState?:
		| "draft"
		| "active"
		| "proven"
		| "crystallized"
		| "stale"
		| "archived";
	excludeImprovements?: boolean;
	limit: number;
	offset: number;
	query?: string;
};

export async function listWorkflowDefinitions(
	input: WorkflowDefinitionsInput,
	context: BaseContext,
) {
	const orgId = requireOrgId(context);
	// Tedix's own background jobs belong to the platform, not to any
	// organization, so an organization's list never contains them — not even
	// for a platform admin looking at a customer org. Platform operators ask
	// for them explicitly with kind "static_platform".
	const includeStatic =
		input.kind === "static_platform" &&
		input.lifecycleState == null &&
		isPlatformPrincipal(context);
	const includeDynamic = input.kind !== "static_platform";
	const query = input.query?.trim().toLowerCase();
	const staticDefinitions = includeStatic
		? STATIC_WORKFLOW_DEFINITIONS.filter((definition) =>
				query
					? [definition.title, definition.description, definition.workflowType]
							.filter(Boolean)
							.join(" ")
							.toLowerCase()
							.includes(query)
					: true,
			)
		: [];
	const staticPage = staticDefinitions.slice(
		input.offset,
		input.offset + input.limit,
	);
	const remaining = input.limit - staticPage.length;
	const dynamicOffset = Math.max(0, input.offset - staticDefinitions.length);

	let dynamicTotal = 0;
	let dynamicDefinitions: WorkflowDefinition[] = [];
	if (includeDynamic) {
		const dynamic = await listExecutableSkillWorkflowsForOrg(
			context.db,
			orgId,
			{
				lifecycleState: input.lifecycleState,
				excludeImprovements: input.excludeImprovements,
				limit: Math.max(1, remaining),
				offset: remaining > 0 ? dynamicOffset : 0,
				query,
			},
		);
		dynamicTotal = dynamic.total;
		if (remaining > 0) {
			dynamicDefinitions = dynamic.entries.map((skill) => ({
				id: dynamicSkillDefinitionId(skill.id),
				kind: "dynamic_skill" as const,
				scope: "organization" as const,
				ownerKind: "tenant" as const,
				sourceKind: "revisioned_skill_source" as const,
				engine: "cloudflare_workflows" as const,
				skillId: skill.id,
				skillSlug: skill.slug ?? null,
				skillRevision: skill.revision,
				tediId: skill.tediId ?? null,
				title: skill.title,
				description: skill.description ?? null,
				binding: "WORKFLOWS",
				entrypoint: "SkillWorkflow",
				triggers: ["operator", "skill_schedule"],
				lifecycleState: skill.lifecycleState ?? null,
				updatedAt: skill.updatedAt ?? null,
				operatorSurface: {
					namespace: "skills" as const,
					runTool: "run_skill_workflow",
					statusTool: "get_skill_workflow_status",
					historyTool: "list_skill_workflow_history",
					revisionsTool: "list_skill_workflow_revisions",
					mutationMode: "governed_skill_revision" as const,
					mutationTool: "propose_skill_workflow_improvement",
				},
			}));
		}
	}

	const definitions: WorkflowDefinition[] = [
		...staticPage,
		...dynamicDefinitions,
	];
	const counts = {
		staticPlatform: staticDefinitions.length,
		dynamicSkill: dynamicTotal,
		total: staticDefinitions.length + dynamicTotal,
	};
	const nextOffset = input.offset + definitions.length;

	return {
		definitions,
		counts,
		offset: input.offset,
		limit: input.limit,
		truncated: nextOffset < counts.total,
		nextOffset: nextOffset < counts.total ? nextOffset : null,
	};
}

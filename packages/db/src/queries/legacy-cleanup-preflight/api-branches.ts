import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

/**
 * Work 1c63ae3f: stored rows that can still reach an older-data branch in
 * apps/api. A branch whose count is zero, and that no current writer feeds,
 * can be deleted.
 */
export function apiBranchChecks(): PreflightCheck[] {
	const mcp = sql`(a.metadata -> 'mcpConfig')`;
	const blog = sql`(a.metadata -> 'blogConfig')`;
	const scopeSync = sql`(a.metadata #> '{mcpConfig,scopeSync}')`;
	const completed = sql`e.kind = 'message.completed'`;
	const content = sql`btrim(e.payload ->> 'content')`;
	return [
		{
			check: "recurring Work templates with an old priority",
			statement: sql`SELECT count(*)::int AS templates,
				count(*) FILTER (WHERE t.value ->> 'priority' = 'medium')::int AS medium,
				count(*) FILTER (WHERE t.value ->> 'priority' = 'critical')::int AS critical
				FROM projects AS p
				CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.metadata -> 'recurringWork') = 'array'
					THEN p.metadata -> 'recurringWork' ELSE '[]'::jsonb END) AS t(value)`,
		},
		{
			check: "Work filed by routing calibration",
			statement: sql`SELECT count(*)::int AS items,
				count(*) FILTER (WHERE disposition IN ('proposed', 'accepted'))::int AS open,
				max(created_at) AS "newestAt"
				FROM work_items WHERE metadata #>> '{source}' = 'routing-calibration'`,
		},
		{
			check: "saved artifacts",
			statement: sql`SELECT count(*)::int AS artifacts,
				count(*) FILTER (WHERE uri LIKE 'r2://tedi-storage/%')::int AS "oldBucketName",
				max(created_at) FILTER (WHERE uri LIKE 'r2://tedi-storage/%') AS "oldBucketNameNewestAt",
				count(*) FILTER (WHERE access_classification IS NULL)::int AS unclassified,
				max(created_at) FILTER (WHERE access_classification IS NULL) AS "unclassifiedNewestAt",
				count(*) FILTER (WHERE kind = 'log' AND conversation_id IS NULL AND access_classification = 'runtime_private'
					AND metadata ->> 'source' = 'workstation_process' AND metadata ->> 'producer' = 'workstation-adapter')::int AS "workstationWithoutChat"
				FROM tedi_artifacts`,
		},
		{
			check: "skills with SKILL.md in files",
			statement: sql`SELECT count(*)::int AS skills,
				count(*) FILTER (WHERE files ? 'SKILL.md')::int AS "skillDocInFiles",
				count(*) FILTER (WHERE files ? 'SKILL.md' AND files ? 'scripts/workflow.ts')::int AS "withWorkflow",
				count(*) FILTER (WHERE files ? 'SKILL.md' AND files ->> 'SKILL.md' IS DISTINCT FROM content)::int AS "differsFromContent"
				FROM skill_entries`,
		},
		{
			check: "app MCP settings that need a default",
			statement: sql`SELECT count(*)::int AS apps,
				count(*) FILTER (WHERE jsonb_typeof(${mcp} -> 'capabilities') IS DISTINCT FROM 'array')::int AS capabilities,
				count(*) FILTER (WHERE jsonb_typeof(${mcp} -> 'enforcePolicies') IS DISTINCT FROM 'boolean')::int AS "enforcePolicies",
				count(*) FILTER (WHERE coalesce(${mcp} ->> 'authMode', '') NOT IN ('public', 'authenticated', 'hybrid', 'proxy-target'))::int AS "authMode",
				count(*) FILTER (WHERE jsonb_typeof(${scopeSync}) = 'object')::int AS "scopeSync",
				count(*) FILTER (WHERE jsonb_typeof(${scopeSync}) = 'object' AND jsonb_typeof(${scopeSync} -> 'enabled') IS DISTINCT FROM 'boolean')::int AS "scopeSyncEnabled",
				count(*) FILTER (WHERE jsonb_typeof(${scopeSync}) = 'object' AND coalesce(${scopeSync} ->> 'strategy', '') NOT IN ('descope-api', 'resource-metadata'))::int AS "scopeSyncStrategy",
				count(*) FILTER (WHERE jsonb_typeof(${scopeSync} -> 'lastError') = 'null')::int AS "scopeSyncNullError"
				FROM apps AS a WHERE jsonb_typeof(${mcp}) = 'object'`,
		},
		{
			check: "app blog settings that need a default",
			statement: sql`SELECT count(*)::int AS apps,
				count(*) FILTER (WHERE jsonb_typeof(${blog} -> 'enabled') IS DISTINCT FROM 'boolean')::int AS enabled,
				count(*) FILTER (WHERE jsonb_typeof(${blog} -> 'imageGeneration') = 'object'
					AND jsonb_typeof(${blog} #> '{imageGeneration,enabled}') IS DISTINCT FROM 'boolean')::int AS "imageGenerationEnabled"
				FROM apps AS a WHERE jsonb_typeof(${blog}) = 'object'`,
		},
		{
			check: "answers by how they were delivered",
			statement: sql`SELECT coalesce(delivered_via, 'none') AS via, count(*)::int AS rows,
				count(*) FILTER (WHERE delivered_at IS NOT NULL)::int AS delivered, max(delivered_at) AS "newestAt"
				FROM work_interaction_deliveries GROUP BY 1 ORDER BY 1`,
		},
		{
			check: "requests without a recipient",
			statement: sql`SELECT count(*)::int AS rows,
				count(*) FILTER (WHERE target_type IS NULL OR target_id IS NULL)::int AS "withoutRecipient"
				FROM work_interactions`,
		},
		{
			check: "Work started from a tedi chat without its origin",
			statement: sql`SELECT count(*)::int AS items,
				count(*) FILTER (WHERE completed_at IS NULL AND cancelled_at IS NULL)::int AS open, max(created_at) AS "newestAt"
				FROM work_items WHERE steward_type = 'tedi' AND source_session_key ILIKE 'agent:%'
					AND provenance ->> 'sessionKey' IS DISTINCT FROM source_session_key`,
		},
		{
			check: "app runs without a request fingerprint",
			statement: sql`SELECT count(*)::int AS runs,
				count(*) FILTER (WHERE policy_decision NOT LIKE '%"requestFingerprint"%')::int AS "withoutFingerprint",
				max(created_at) FILTER (WHERE policy_decision NOT LIKE '%"requestFingerprint"%') AS "newestAt"
				FROM os_gadget_executions`,
		},
		{
			check: "embedded profiles that name the old comment action",
			statement: sql`SELECT count(*)::int AS installations,
				count(*) FILTER (WHERE provenance -> 'portableWebMcp' IS NOT NULL)::int AS "withProfile",
				count(*) FILTER (WHERE provenance::text LIKE '%"work.add_comment"%')::int AS "oldName"
				FROM provider_installations`,
		},
		{
			check: "customer gateways mounted before the read-only rule",
			statement: sql`SELECT count(*)::int AS gateways,
				count(*) FILTER (WHERE t.entry ? 'toolIds')::int AS "withToolList",
				count(*) FILTER (WHERE t.entry -> 'readOnly' IS DISTINCT FROM 'true'::jsonb)::int AS "withoutReadOnly"
				FROM provider_installations AS i
				JOIN apps AS a ON a.organization_id = i.customer_organization_id
				CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(${mcp} -> 'aggregateApps') = 'array'
					THEN ${mcp} -> 'aggregateApps' ELSE '[]'::jsonb END) AS t(entry)
				WHERE t.entry ->> 'prefix' = i.host_tenant_namespace`,
		},
		{
			check: "share links without a permanent id",
			statement: sql`SELECT count(*)::int AS links, count(*) FILTER (WHERE public_id IS NULL)::int AS "withoutId"
				FROM os_share_links`,
		},
		{
			check: "office editor revisions without a version",
			statement: sql`SELECT count(*)::int AS revisions,
				count(*) FILTER (WHERE r.manifest NOT LIKE '%"blueprintVersion"%')::int AS "withoutVersion"
				FROM os_gadgets AS g JOIN os_gadget_revisions AS r ON r.id = g.current_revision_id
				WHERE r.manifest LIKE '%"slot"%'`,
		},
		{
			check: "workflow step files by path",
			statement: sql`SELECT count(*)::int AS files,
				count(*) FILTER (WHERE path ~ '/attempts/[0-9]+\\.json$')::int AS "flatAttempts",
				max(created_at) FILTER (WHERE path ~ '/attempts/[0-9]+\\.json$') AS "flatNewestAt"
				FROM skill_run_artifacts`,
		},
		{
			check: "queued entity links removed without an end date",
			statement: sql`SELECT count(*)::int AS rows,
				count(*) FILTER (WHERE entity_kind = 'entity_resolution' AND operation = 'delete'
					AND coalesce(payload ->> 'validTo', '') = '')::int AS "withoutEndDate"
				FROM graph_projection_outbox`,
		},
		{
			check: "routing summaries by key version",
			statement: sql`SELECT count(*)::int AS rows,
				count(*) FILTER (WHERE jsonb_array_length(scope_key::jsonb) < 5)::int AS "withoutVersion",
				max(computed_at) FILTER (WHERE jsonb_array_length(scope_key::jsonb) < 5) AS "newestAt"
				FROM routing_outcome_snapshots`,
		},
		{
			check: "tools without a write class",
			statement: sql`SELECT count(*)::int AS tools, count(*) FILTER (WHERE write_capability IS NULL)::int AS unclassified
				FROM app_tools`,
		},
		{
			check: "Home runs whose worker stopped early",
			statement: sql`SELECT count(*)::int AS runs,
				count(*) FILTER (WHERE metadata ->> 'childRunStatus' = 'partial')::int AS partial,
				count(*) FILTER (WHERE metadata ->> 'childRunStatus' = 'partial'
					AND btrim(regexp_replace(coalesce(metadata ->> 'childRunPreview', ''), '\\[Turn stopped early:[^\\]]*\\]', '', 'g')) = '')::int AS "markerOnly",
				max(created_at) FILTER (WHERE metadata ->> 'childRunStatus' = 'partial'
					AND btrim(regexp_replace(coalesce(metadata ->> 'childRunPreview', ''), '\\[Turn stopped early:[^\\]]*\\]', '', 'g')) = '') AS "markerOnlyNewestAt"
				FROM kernel_runtime_runs`,
		},
		{
			check: "Home replies in older wording",
			statement: sql`SELECT count(*)::int AS replies,
				count(*) FILTER (WHERE ${content} = 'I delegated this Home turn to the selected tedi and linked the child run back to Home.'
					AND e.payload #>> '{metadata,homeNarration}' IS NULL)::int AS "unmarkedHandOff",
				count(*) FILTER (WHERE ${content} ~ '^I couldn''t finish this request\\. (The worker''s turn failed before it produced anything: .*|Nothing was produced)\\. Please try again\\.$')::int AS "echoedFailure",
				count(*) FILTER (WHERE ${content} ~ '^The delegated tedi reported that the assignment failed\\.( Latest evidence: .*)?$')::int AS "failedEvidence",
				count(*) FILTER (WHERE ${content} ~ '^I couldn''t finish this request\\. The hand-off could not start: .*\\. Ask Home to retry with a worker that has access to the required source or tool\\.$')::int AS "preflightFailure",
				count(*) FILTER (WHERE ${content} ~ '^I couldn''t finish this request\\.\\s+This turn ended without a reply')::int AS "relayedFailure",
				count(*) FILTER (WHERE ${content} ~ '^This turn ended without a reply\\y.*\\yReason:')::int AS "rawFailure"
				FROM kernel_runtime_events AS e WHERE ${completed}`,
		},
	];
}

/** Offline schema scaffold. Never opens a database. */
import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "@babel/parser";
import { getColumns, getTableName, is, SQL, sql } from "drizzle-orm";
import {
	getTableConfig,
	SQLiteDialect,
	SQLiteTable,
} from "drizzle-orm/sqlite-core";
import * as source from "../src/schema/index";
import * as catalog from "../src/schema/catalog";

const dialect = new SQLiteDialect();
const catalogTables = new Set<unknown>(Object.values(catalog));
/**
 * Postgres-only monotonic insertion sequence columns for tables whose queries
 * page by durable numeric insertion order (`insertionSequence(db, table)`),
 * replacing SQLite's implicit `rowid`.
 */
export const PG_INSERTION_SEQUENCE_TABLES: Record<
	string,
	{ uniqueIndex?: string }
> = {
	tedi_approval_requests: {},
	tedi_call_costs: {},
	work_approval_decisions: {},
	work_attempt_messages: {},
	work_interaction_responses: {},
	workspace_output_index: {
		uniqueIndex: "workspace_output_index_sequence_unique",
	},
};

// Retired D1-only tables kept only for historical SQLite foreign keys.
const excludedTables = new Set(["tedi_tasks"]);
// These receipt constraints have identical non-null semantics in both stores.
const receiptIndexes = new Set([
	"billing_usage_charges.uniq_billing_charge_gateway_log",
	"billing_usage_charges.uniq_billing_charge_provider_usage",
	"billing_service_credit_reservations.uniq_billing_service_reservation_provider_usage",
]);

function columnKey(
	keys: Map<string, string>,
	tableName: string,
	physicalColumn: string,
): string {
	const key = keys.get(physicalColumn);
	if (!key)
		throw new Error(
			`Missing column ${tableName}.${physicalColumn} referenced by PG schema override`,
		);
	return JSON.stringify(key);
}

// Reviewed Postgres index definitions preserving expression, partial, or
// bounded btree semantics when the SQLite definition cannot be projected verbatim.
const portedIndexes: Record<string, (keys: Map<string, string>) => string> = {
	"apps.idx_app_mcp_audience": (keys) => {
		const metadata = columnKey(keys, "apps", "metadata");
		const customMcpDomain = columnKey(keys, "apps", "custom_mcp_domain");
		const slug = columnKey(keys, "apps", "slug");
		return `index("idx_app_mcp_audience").on(sql\`COALESCE(NULLIF(\${t[${metadata}]} #>> '{mcpConfig,expectedAudience}', ''), 'https://' || COALESCE(\${t[${customMcpDomain}]}, \${t[${slug}]} || '.mcp.tedix.dev') || '/mcp')\`),`;
	},
	"apps.idx_app_mcp_descope_resource": (keys) => {
		const metadata = columnKey(keys, "apps", "metadata");
		return `index("idx_app_mcp_descope_resource").on(sql\`(\${t[${metadata}]} #>> '{mcpConfig,descopeResourceId}')\`),`;
	},
	// Keep the expression identical to jsonRead(metadata, ["runId"]) in
	// queries/billing/spending.ts.
	"billing_usage_charges.idx_billing_charge_org_run": (keys) => {
		const orgId = columnKey(keys, "billing_usage_charges", "organization_id");
		const metadata = columnKey(keys, "billing_usage_charges", "metadata");
		return `index("idx_billing_charge_org_run").on(t[${orgId}], sql\`(\${t[${metadata}]} #>> '{runId}'::text[])\`),`;
	},
	"machine_devices.uq_machine_devices_active_name": (keys) => {
		const orgId = columnKey(keys, "machine_devices", "org_id");
		const nameKey = columnKey(keys, "machine_devices", "name_key");
		const revokedAt = columnKey(keys, "machine_devices", "revoked_at");
		return `uniqueIndex("uq_machine_devices_active_name").on(t[${orgId}], t[${nameKey}]).where(sql\`\${t[${revokedAt}]} IS NULL\`),`;
	},
	"organization_members.uniq_org_member_user": (keys) => {
		const orgId = columnKey(keys, "organization_members", "organization_id");
		const userId = columnKey(keys, "organization_members", "user_id");
		return `uniqueIndex("uniq_org_member_user").on(t[${orgId}], t[${userId}]).where(sql\`\${t[${userId}]} IS NOT NULL\`),`;
	},
	"organization_purpose_charters.uniq_org_purpose_active": (keys) => {
		const orgId = columnKey(keys, "organization_purpose_charters", "org_id");
		const status = columnKey(keys, "organization_purpose_charters", "status");
		return `uniqueIndex("uniq_org_purpose_active").on(t[${orgId}]).where(sql\`\${t[${status}]} = 'active'\`),`;
	},
	"os_gadget_revisions.os_gadget_revisions_card_source_org_idx": (keys) => {
		const orgId = columnKey(keys, "os_gadget_revisions", "organization_id");
		const gadgetId = columnKey(keys, "os_gadget_revisions", "gadget_id");
		const id = columnKey(keys, "os_gadget_revisions", "id");
		const manifest = columnKey(keys, "os_gadget_revisions", "manifest");
		return `index("os_gadget_revisions_card_source_org_idx").on(t[${orgId}], t[${gadgetId}], t[${id}]).where(sql\`((\${t[${manifest}]}::jsonb #>> '{entry}') IN ('tedix:app/card-review', 'tedix:app/decision-deck') OR ((\${t[${manifest}]}::jsonb #>> '{entry}') = 'tedix:runtime/v1' AND (\${t[${manifest}]}::jsonb #>> '{config,settings,workView}') = 'deck'))\`),`;
	},
	"tedi_approval_requests.idx_approval_requests_delegated_owner": (keys) => {
		const orgId = columnKey(keys, "tedi_approval_requests", "org_id");
		const delegatedOwnerId = columnKey(
			keys,
			"tedi_approval_requests",
			"delegated_owner_id",
		);
		const resolvedAt = columnKey(keys, "tedi_approval_requests", "resolved_at");
		return `index("idx_approval_requests_delegated_owner").on(t[${orgId}], t[${delegatedOwnerId}], t[${resolvedAt}]).where(sql\`\${t[${delegatedOwnerId}]} IS NOT NULL\`),`;
	},
	"tedi_approval_requests.idx_approval_requests_pending_expiry": (keys) => {
		const expiresAt = columnKey(keys, "tedi_approval_requests", "expires_at");
		const status = columnKey(keys, "tedi_approval_requests", "status");
		return `index("idx_approval_requests_pending_expiry").on(t[${expiresAt}]).where(sql\`\${t[${status}]} = 'pending'\`),`;
	},
	"tedi_approval_requests.idx_approval_requests_open_execution": (keys) => {
		const status = columnKey(keys, "tedi_approval_requests", "status");
		const actionType = columnKey(keys, "tedi_approval_requests", "action_type");
		const executionStatus = columnKey(
			keys,
			"tedi_approval_requests",
			"execution_status",
		);
		const executionDismissedAt = columnKey(
			keys,
			"tedi_approval_requests",
			"execution_dismissed_at",
		);
		const expiresAt = columnKey(keys, "tedi_approval_requests", "expires_at");
		return `index("idx_approval_requests_open_execution").on(t[${executionStatus}], t[${expiresAt}]).where(sql\`\${t[${status}]} = 'approved' AND \${t[${actionType}]} = 'mcp.tool_call' AND \${t[${executionStatus}]} IN ('queued', 'running', 'failed') AND \${t[${executionDismissedAt}]} IS NULL\`),`;
	},
	"agent_session_requests.idx_agent_session_requests_open_unfiled": (keys) => {
		const orgId = columnKey(keys, "agent_session_requests", "organization_id");
		const userId = columnKey(keys, "agent_session_requests", "user_id");
		const sourceAt = columnKey(keys, "agent_session_requests", "source_at");
		const projectId = columnKey(keys, "agent_session_requests", "project_id");
		const status = columnKey(keys, "agent_session_requests", "status");
		return `index("idx_agent_session_requests_open_unfiled").on(t[${orgId}], t[${userId}], t[${sourceAt}]).where(sql\`\${t[${projectId}]} IS NULL AND \${t[${status}]} NOT IN ('done', 'cancelled')\`),`;
	},
	// Body retention and backfill sweeps (queries/agent-session-turn-reads.ts).
	"agent_session_events.idx_agent_session_events_body_retention": (keys) => {
		const processedAt = columnKey(keys, "agent_session_events", "processed_at");
		const id = columnKey(keys, "agent_session_events", "id");
		const status = columnKey(keys, "agent_session_events", "status");
		const archivedAt = columnKey(
			keys,
			"agent_session_events",
			"body_archived_at",
		);
		return `index("idx_agent_session_events_body_retention").on(t[${processedAt}], t[${id}]).where(sql\`\${t[${status}]} = 'processed' AND \${t[${archivedAt}]} IS NULL\`),`;
	},
	"agent_session_events.idx_agent_session_events_body_backfill": (keys) => {
		const processedAt = columnKey(keys, "agent_session_events", "processed_at");
		const id = columnKey(keys, "agent_session_events", "id");
		const status = columnKey(keys, "agent_session_events", "status");
		const archivedAt = columnKey(
			keys,
			"agent_session_events",
			"body_archived_at",
		);
		const r2Key = columnKey(keys, "agent_session_events", "body_r2_key");
		return `index("idx_agent_session_events_body_backfill").on(t[${processedAt}], t[${id}]).where(sql\`\${t[${status}]} = 'processed' AND \${t[${archivedAt}]} IS NULL AND \${t[${r2Key}]} IS NULL\`),`;
	},
	"memory_facts.idx_memory_facts_org_source_hash": (keys) => {
		const orgId = columnKey(keys, "memory_facts", "organization_id");
		const sourceHash = columnKey(keys, "memory_facts", "source_hash");
		return `index("idx_memory_facts_org_source_hash").on(t[${orgId}], t[${sourceHash}]).where(sql\`\${t[${sourceHash}]} IS NOT NULL\`),`;
	},
	// Temporal recall compares ISO date text in byte order before it parses
	// times (queries/memory-graph/hybrid-recall.ts). Keep these expressions
	// identical to the query's; SQLite indexes datetime() instead.
	"memory_facts.idx_memory_facts_org_recall_time": (keys) => {
		const orgId = columnKey(keys, "memory_facts", "organization_id");
		const validFrom = columnKey(keys, "memory_facts", "valid_from");
		const createdAt = columnKey(keys, "memory_facts", "created_at");
		const archivedAt = columnKey(keys, "memory_facts", "archived_at");
		return `index("idx_memory_facts_org_recall_time").on(t[${orgId}], sql\`(coalesce(\${t[${validFrom}]}, \${t[${createdAt}]}) COLLATE "C")\`).where(sql\`\${t[${archivedAt}]} IS NULL\`),`;
	},
	"memory_facts.idx_memory_facts_org_recall_until": (keys) => {
		const orgId = columnKey(keys, "memory_facts", "organization_id");
		const validTo = columnKey(keys, "memory_facts", "valid_to");
		const archivedAt = columnKey(keys, "memory_facts", "archived_at");
		return `index("idx_memory_facts_org_recall_until").on(t[${orgId}], sql\`(\${t[${validTo}]} COLLATE "C")\`).where(sql\`\${t[${archivedAt}]} IS NULL AND \${t[${validTo}]} IS NOT NULL\`),`;
	},
	"work_items.idx_work_items_delegation_root": (keys) => {
		const orgId = columnKey(keys, "work_items", "org_id");
		const delegationRootId = columnKey(
			keys,
			"work_items",
			"delegation_root_id",
		);
		return `index("idx_work_items_delegation_root").on(t[${orgId}], t[${delegationRootId}]).where(sql\`\${t[${delegationRootId}]} IS NOT NULL\`),`;
	},
	// Postgres btree entries are capped near 2.7 KB and reports can be longer, so
	// keep whether a report exists rather than indexing unbounded report text.
	"work_items.idx_work_items_observer_report_woken": (keys) => {
		const orgId = columnKey(keys, "work_items", "org_id");
		const projectId = columnKey(keys, "work_items", "project_id");
		const repositoryObserver = columnKey(
			keys,
			"work_items",
			"repository_observer",
		);
		const report = columnKey(keys, "work_items", "report");
		const observerWokenAt = columnKey(keys, "work_items", "observer_woken_at");
		return `index("idx_work_items_observer_report_woken").on(t[${orgId}], t[${projectId}], t[${repositoryObserver}], sql\`(\${t[${report}]} IS NULL)\`, t[${observerWokenAt}]),`;
	},
};

// Postgres-only indexes not declared on the D1 table.
const pgOnlyIndexes: Record<
	string,
	Array<(keys: Map<string, string>) => string>
> = {
	audit_delivery_outbox: [
		(keys) => {
			const orgId = columnKey(keys, "audit_delivery_outbox", "organization_id");
			const timestamp = columnKey(keys, "audit_delivery_outbox", "timestamp");
			return `index("idx_audit_delivery_outbox_org_timestamp").on(t[${orgId}], t[${timestamp}]),`;
		},
		(keys) => {
			const timestamp = columnKey(keys, "audit_delivery_outbox", "timestamp");
			const id = columnKey(keys, "audit_delivery_outbox", "id");
			return `index("idx_audit_delivery_outbox_timestamp_id").on(t[${timestamp}], t[${id}]),`;
		},
		// readAuditStores runs every Postgres audit read against the outbox as
		// well, so it needs the audit_events read paths; the drain's per-org
		// ranking orders by (timestamp, id) inside each organization.
		(keys) => {
			const orgId = columnKey(keys, "audit_delivery_outbox", "organization_id");
			const timestamp = columnKey(keys, "audit_delivery_outbox", "timestamp");
			const id = columnKey(keys, "audit_delivery_outbox", "id");
			return `index("idx_audit_delivery_outbox_org_timestamp_id").on(t[${orgId}], t[${timestamp}], t[${id}]),`;
		},
		(keys) => {
			const orgId = columnKey(keys, "audit_delivery_outbox", "organization_id");
			const actorId = columnKey(keys, "audit_delivery_outbox", "actor_id");
			const timestamp = columnKey(keys, "audit_delivery_outbox", "timestamp");
			return `index("idx_audit_delivery_outbox_org_actor_timestamp").on(t[${orgId}], t[${actorId}], t[${timestamp}]),`;
		},
	],
	audit_events: [
		(keys) => {
			const orgId = columnKey(keys, "audit_events", "organization_id");
			const actorId = columnKey(keys, "audit_events", "actor_id");
			const timestamp = columnKey(keys, "audit_events", "timestamp");
			return `index("idx_audit_events_org_actor_timestamp").on(t[${orgId}], t[${actorId}], t[${timestamp}]),`;
		},
	],
	// Settlement reads max(sequence) and walks sequence ranges every tick.
	tedi_call_costs: [
		() => `index("idx_call_costs_sequence").on(t["sequence"]),`,
		() =>
			`index("idx_call_costs_org_tedi_snapshot").on(t["orgId"], t["tediId"], t["snapshotAt"]),`,
	],
	// countLinkableSameDomainFacts reads a domain's newest live facts. The D1
	// index (..., archived_at, valid_to, created_at) cannot order by created_at
	// in Postgres, because IS NULL is not an equality pathkey. An ascending key
	// scanned backward matches ORDER BY created_at DESC (NULLS FIRST).
	memory_facts: [
		(keys) => {
			const orgId = columnKey(keys, "memory_facts", "organization_id");
			const domainId = columnKey(keys, "memory_facts", "domain_id");
			const createdAt = columnKey(keys, "memory_facts", "created_at");
			const archivedAt = columnKey(keys, "memory_facts", "archived_at");
			const validTo = columnKey(keys, "memory_facts", "valid_to");
			return `index("idx_memory_facts_org_domain_live_created").on(t[${orgId}], t[${domainId}], t[${createdAt}]).where(sql\`\${t[${archivedAt}]} IS NULL AND \${t[${validTo}]} IS NULL\`),`;
		},
		// Lesson reads use bytewise topic ranges even on locale-collated databases.
		(keys) => {
			const orgId = columnKey(keys, "memory_facts", "organization_id");
			const topicKey = columnKey(keys, "memory_facts", "topic_key");
			const archivedAt = columnKey(keys, "memory_facts", "archived_at");
			const validTo = columnKey(keys, "memory_facts", "valid_to");
			return `index("idx_memory_facts_org_live_topic_prefix").on(t[${orgId}], sql\`\${t[${topicKey}]} COLLATE "C"\`).where(sql\`\${t[${topicKey}]} IS NOT NULL AND \${t[${archivedAt}]} IS NULL AND \${t[${validTo}]} IS NULL\`),`;
		},
	],
	// The decision-label sweep reads max(sequence) of each receipt ledger and
	// walks sequence ranges (the D1 rowid cursor).
	tedi_approval_requests: [
		() => `index("idx_approval_requests_sequence").on(t["sequence"]),`,
	],
	work_approval_decisions: [
		() => `index("idx_work_approval_decisions_sequence").on(t["sequence"]),`,
	],
	external_agent_attributions: [
		() =>
			`index("idx_external_agent_attribution_org_principal_occurred").on(t["organizationId"], t["principalId"], t["occurredAt"]),`,
	],
	work_attempt_outcomes: [
		() =>
			`index("idx_work_attempt_outcome_org_kind_finished").on(t["orgId"], t["workKind"], t["finishedAt"]),`,
	],
	work_events: [
		() =>
			`index("idx_work_events_item_type_occurred").on(t["orgId"], t["workItemId"], t["eventType"], t["occurredAt"]),`,
		() =>
			`index("idx_work_events_held_digest_due").on(sql\`(\${t["payload"]} #>> '{proposalVerdict,digestAfter}'::text[])\`, t["workItemId"]).where(sql\`\${t["eventType"]} = 'work.proposal_held'\`),`,
		(keys) => {
			const orgId = columnKey(keys, "work_events", "org_id");
			const workItemId = columnKey(keys, "work_events", "work_item_id");
			const eventType = columnKey(keys, "work_events", "event_type");
			return `index("idx_work_events_item_lane_grant").on(t[${orgId}], t[${workItemId}]).where(sql\`\${t[${eventType}]} = 'lane.attempt_granted'\`),`;
		},
	],
	work_items: [
		(keys) => {
			const orgId = columnKey(keys, "work_items", "org_id");
			const id = columnKey(keys, "work_items", "id");
			return `index("idx_work_items_org_id_prefix").on(t[${orgId}], sql\`\${t[${id}]} COLLATE "C"\`),`;
		},
	],
	work_interactions: [
		() =>
			`index("idx_work_interactions_digest_verdict_ids").using("gin", sql\`(\${t["metadata"]} #> '{proposalVerdictIds}'::text[])\`).where(sql\`(\${t["metadata"]} #> '{proposalVerdictIds}'::text[]) IS NOT NULL\`),`,
	],
	work_interaction_responses: [
		() => `index("idx_work_interaction_responses_sequence").on(t["sequence"]),`,
	],
	// Work wait reads one item's attempt messages in sequence order.
	work_attempt_messages: [
		(keys) => {
			const orgId = columnKey(keys, "work_attempt_messages", "org_id");
			const workItemId = columnKey(
				keys,
				"work_attempt_messages",
				"work_item_id",
			);
			return `index("idx_work_attempt_messages_item_sequence").on(t[${orgId}], t[${workItemId}], t["sequence"]),`;
		},
	],
	// Hot MCP surface reads join CSP rows to app_tools by app_tool_id.
	app_tool_csp_domains: [
		(keys) => {
			const toolId = columnKey(keys, "app_tool_csp_domains", "app_tool_id");
			return `index("idx_app_tool_csp_domains_tool").on(t[${toolId}]),`;
		},
	],
	// Lexical recall reads a bounded run of each matching entity's active
	// mentions; idx_memory_entity_resolution_entity read every resolution of a
	// common name from the heap before the limit (thousands per entity).
	memory_entity_resolutions: [
		(keys) => {
			const orgId = columnKey(
				keys,
				"memory_entity_resolutions",
				"organization_id",
			);
			const entityId = columnKey(
				keys,
				"memory_entity_resolutions",
				"entity_id",
			);
			const mentionId = columnKey(
				keys,
				"memory_entity_resolutions",
				"mention_id",
			);
			const status = columnKey(keys, "memory_entity_resolutions", "status");
			const validTo = columnKey(keys, "memory_entity_resolutions", "valid_to");
			return `index("idx_memory_entity_resolution_active_entity").on(t[${orgId}], t[${entityId}], t[${mentionId}]).where(sql\`\${t[${status}]} = 'active' AND \${t[${validTo}]} IS NULL\`),`;
		},
	],
};

const portedChecks: Record<string, (keys: Map<string, string>) => string> = {
	"machine_devices.chk_machine_devices_strings": (keys) => {
		const name = columnKey(keys, "machine_devices", "name");
		const keyHash = columnKey(keys, "machine_devices", "key_hash");
		const linkedByName = columnKey(keys, "machine_devices", "linked_by_name");
		return `check("chk_machine_devices_strings", sql\`length(\${t[${name}]}) BETWEEN 1 AND 100 AND length(\${t[${keyHash}]}) = 64 AND (\${t[${linkedByName}]} IS NULL OR length(\${t[${linkedByName}]}) <= 200)\`),`;
	},
	"machine_tool_grants.chk_machine_tool_grants_bounds": (keys) => {
		const command = columnKey(keys, "machine_tool_grants", "command");
		const folder = columnKey(keys, "machine_tool_grants", "folder");
		return `check("chk_machine_tool_grants_bounds", sql\`(\${t[${command}]} IS NULL OR length(\${t[${command}]}) <= 500) AND (\${t[${folder}]} IS NULL OR length(\${t[${folder}]}) <= 40)\`),`;
	},
	"tedi_owner_permissions.chk_tedi_owner_permission_setting": (keys) => {
		const setting = columnKey(keys, "tedi_owner_permissions", "setting");
		return `check("chk_tedi_owner_permission_setting", sql\`\${t[${setting}]} IN ('granted', 'removed')\`),`;
	},
	"tedi_owner_permissions.chk_tedi_owner_permission_revision": (keys) => {
		const revision = columnKey(keys, "tedi_owner_permissions", "revision");
		return `check("chk_tedi_owner_permission_revision", sql\`\${t[${revision}]} > 0\`),`;
	},
	"graph_retrieval_evidence_archives.chk_graph_retrieval_evidence_archive": (
		keys,
	) => {
		const table = "graph_retrieval_evidence_archives";
		const policy = columnKey(keys, table, "policy");
		const sha256 = columnKey(keys, table, "sha256");
		const bytes = columnKey(keys, table, "bytes");
		return `check("chk_graph_retrieval_evidence_archive", sql\`\${t[${policy}]} IN ('benchmark', 'graduation') AND length(\${t[${sha256}]}) = 64 AND \${t[${bytes}]} > 0\`),`;
	},
};

export async function generatePgSchemaSource(): Promise<{
	source: string;
	review: string[];
	tableCount: number;
}> {
	const seenExcludedTables = new Set<string>();
	const tables = (Object.entries(source) as [string, unknown][]).filter(
		(entry): entry is [string, SQLiteTable] => {
			if (!is(entry[1], SQLiteTable)) return false;
			const tableName = getTableName(entry[1]);
			if (excludedTables.has(tableName)) {
				seenExcludedTables.add(tableName);
				return false;
			}
			return true;
		},
	);
	// Read the canonical input list without executing config or loading local env files.
	const config = parse(
		readFileSync(new URL("../drizzle.config.ts", import.meta.url), "utf8"),
		{
			sourceType: "module",
			plugins: ["typescript"],
		},
	);
	const exported = config.program.body.find(
		(node) => node.type === "ExportDefaultDeclaration",
	);
	const call = exported?.declaration;
	const options =
		call?.type === "CallExpression" ? call.arguments[0] : undefined;
	const input =
		options?.type === "ObjectExpression"
			? options.properties.find(
					(property) =>
						property.type === "ObjectProperty" &&
						property.key.type === "Identifier" &&
						property.key.name === "schema",
				)
			: undefined;
	if (
		input?.type !== "ObjectProperty" ||
		input.value.type !== "ArrayExpression"
	)
		throw new Error("Expected a literal Drizzle schema input list");
	const physicalNames = new Set(tables.map(([, table]) => getTableName(table)));
	const exportNames = new Set(tables.map(([name]) => name));
	for (const entry of input.value.elements) {
		if (entry?.type !== "StringLiteral")
			throw new Error("Expected a literal schema module path");
		const module = await import(
			new URL("../" + entry.value, import.meta.url).href
		);
		for (const [name, table] of Object.entries(module)) {
			if (!is(table, SQLiteTable)) continue;
			const tableName = getTableName(table);
			if (excludedTables.has(tableName)) {
				seenExcludedTables.add(tableName);
				continue;
			}
			if (physicalNames.has(tableName)) continue;
			if (exportNames.has(name))
				throw new Error(`Conflicting table export: ${name}`);
			tables.push([name, table]);
			physicalNames.add(tableName);
			exportNames.add(name);
		}
	}
	const lines = [
		"// Generated by scripts/generate-pg-schema.ts. Lane owners review constraints and triggers before moving a domain.",
		'import { sql, getColumns, getTableName } from "drizzle-orm";',
		'import { pgSchema, pgTable, text, jsonb, bigint, boolean, doublePrecision, timestamp, primaryKey, foreignKey, uniqueIndex, index, check, type AnyPgColumn, type PgTable } from "drizzle-orm/pg-core";',
		'export const catalogSchema = pgSchema("catalog");',
	];
	const review: string[] = [];
	const usedSequenceTables = new Set<string>();
	const usedReceiptIndexes = new Set<string>();
	const usedPortedIndexes = new Set<string>();
	const usedPortedChecks = new Set<string>();
	const usedPgOnlyIndexes = new Set<string>();
	for (const [name, table] of tables) {
		const config = getTableConfig(table);
		const columns = getColumns(table);
		const keys = new Map(
			Object.entries(columns).map(([key, column]) => [column.name, key]),
		);
		const sequenceConfig = PG_INSERTION_SEQUENCE_TABLES[config.name];
		lines.push(
			`export const ${name} = ${catalogTables.has(table) ? "catalogSchema.table" : "pgTable"}(${JSON.stringify(config.name)}, {`,
		);
		if (sequenceConfig) {
			usedSequenceTables.add(config.name);
			if (!keys.has("sequence")) {
				lines.push(
					`"sequence": bigint("sequence", { mode: "number" }).generatedByDefaultAsIdentity(),`,
				);
			}
		}
		for (const [key, column] of Object.entries(columns)) {
			const physical = JSON.stringify(column.name);
			const builders: Record<string, string> = {
				SQLiteText: `text(${physical})`,
				SQLiteTextJson: `jsonb(${physical})`,
				SQLiteBoolean: `boolean(${physical})`,
				SQLiteInteger: `bigint(${physical}, { mode: "number" })`,
				SQLiteReal: `doublePrecision(${physical})`,
				SQLiteTimestamp: `timestamp(${physical}, { withTimezone: true, mode: "date" })`,
			};
			let builder =
				column.columnType === "SQLiteCustomColumn" &&
				config.name === "work_items" &&
				column.name === "acceptance_contract"
					? `jsonb(${physical})`
					: builders[column.columnType];
			if (!builder)
				throw new Error(`Unmapped column ${config.name}.${column.name}`);
			if ((column as { autoIncrement?: boolean }).autoIncrement)
				builder += ".generatedByDefaultAsIdentity()";
			if (column.primary) builder += ".primaryKey()";
			else if (column.notNull) builder += ".notNull()";
			if (column.isUnique) builder += ".unique()";
			if (column.default !== undefined) {
				if (is(column.default, SQL)) {
					let raw = dialect.sqlToQuery(column.default).sql;
					if (/randomblob/i.test(raw)) raw = "gen_random_uuid()::text";
					if (/datetime\('now'\)/i.test(raw)) raw = "CURRENT_TIMESTAMP";
					if (
						/current_timestamp/i.test(raw) &&
						column.columnType === "SQLiteText"
					)
						raw = `to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`;
					builder += `.default(sql.raw(${JSON.stringify(raw)}))`;
				} else builder += `.default(${JSON.stringify(column.default)})`;
			}
			if (column.defaultFn) {
				const body = column.defaultFn.toString();
				if (
					!body.includes("crypto.randomUUID") &&
					!body.includes("new Date().toISOString")
				)
					throw new Error(
						`Review runtime default ${config.name}.${column.name}`,
					);
				builder += `.$defaultFn(${body})`;
			}
			if (column.generated)
				review.push(
					`${config.name}.${column.name}: generated expression must be ported by its lane`,
				);
			lines.push(`${JSON.stringify(key)}: ${builder},`);
		}
		lines.push("}, (t) => [");
		if (sequenceConfig?.uniqueIndex) {
			lines.push(
				`uniqueIndex(${JSON.stringify(sequenceConfig.uniqueIndex)}).on(t["sequence"]),`,
			);
		}
		for (const pk of config.primaryKeys)
			lines.push(
				`primaryKey({ columns: [${pk.columns.map((c) => `t[${JSON.stringify(keys.get(c.name))}]`).join(",")}]}),`,
			);
		for (const u of config.uniqueConstraints)
			lines.push(
				`uniqueIndex(${JSON.stringify(u.name)}).on(${u.columns.map((c) => `t[${JSON.stringify(keys.get(c.name))}]`).join(",")}),`,
			);
		for (const idx of config.indexes) {
			const c = idx.config;
			const indexId = `${config.name}.${c.name}`;
			if (receiptIndexes.has(indexId)) {
				const column = c.columns[0];
				if (
					!c.unique ||
					c.columns.length !== 1 ||
					!column ||
					is(column, SQL) ||
					!c.where ||
					dialect.sqlToQuery(c.where).sql !==
						dialect.sqlToQuery(sql`${column} IS NOT NULL`).sql
				)
					throw new Error(`Review changed receipt index ${indexId}`);
				usedReceiptIndexes.add(indexId);
				const key = JSON.stringify(keys.get(column.name));
				lines.push(
					`uniqueIndex(${JSON.stringify(c.name)}).on(t[${key}]).where(sql\`\${t[${key}]} IS NOT NULL\`),`,
				);
				continue;
			}
			const ported = portedIndexes[indexId];
			if (ported) {
				usedPortedIndexes.add(indexId);
				lines.push(ported(keys));
				continue;
			}
			if (c.where || c.columns.some((column) => is(column, SQL))) {
				review.push(
					`${indexId}: expression or partial index must be ported by its lane`,
				);
				continue;
			}
			lines.push(
				`${c.unique ? "uniqueIndex" : "index"}(${JSON.stringify(c.name)}).on(${c.columns.map((column) => `t[${JSON.stringify(keys.get((column as { name: string }).name))}]`).join(",")}),`,
			);
		}
		const extraIndexes = pgOnlyIndexes[config.name];
		if (extraIndexes) {
			usedPgOnlyIndexes.add(config.name);
			for (const buildIndex of extraIndexes) lines.push(buildIndex(keys));
		}
		for (const fk of config.foreignKeys) {
			const reference = fk.reference();
			const foreignName = getTableName(reference.foreignTable);
			if (!tables.some(([, table]) => getTableName(table) === foreignName))
				throw new Error(`Missing referenced table: ${foreignName}`);
			lines.push(
				`foreignKey({ name: ${JSON.stringify(fk.getName())}, columns: [${reference.columns.map((column) => `t[${JSON.stringify(keys.get(column.name))}]`).join(",")}], foreignColumns: [${reference.foreignColumns.map((column) => `referencedColumn(${JSON.stringify(foreignName)}, ${JSON.stringify(column.name)})`).join(",")}] }).onDelete(${JSON.stringify(fk.onDelete ?? "no action")}).onUpdate(${JSON.stringify(fk.onUpdate ?? "no action")}),`,
			);
		}
		for (const c of config.checks) {
			const checkId = `${config.name}.${c.name}`;
			const ported = portedChecks[checkId];
			if (ported) {
				usedPortedChecks.add(checkId);
				lines.push(ported(keys));
			} else {
				review.push(`${checkId}: check must be ported by its lane`);
			}
		}
		lines.push("]);");
	}
	for (const tableName of excludedTables)
		if (!seenExcludedTables.has(tableName))
			throw new Error(`Stale excludedTables override: ${tableName}`);
	for (const tableName of Object.keys(PG_INSERTION_SEQUENCE_TABLES))
		if (!usedSequenceTables.has(tableName))
			throw new Error(
				`Stale PG_INSERTION_SEQUENCE_TABLES override: ${tableName}`,
			);
	for (const indexId of receiptIndexes)
		if (!usedReceiptIndexes.has(indexId))
			throw new Error(`Stale receiptIndexes override: ${indexId}`);
	for (const indexId of Object.keys(portedIndexes))
		if (!usedPortedIndexes.has(indexId))
			throw new Error(`Stale portedIndexes override: ${indexId}`);
	for (const checkId of Object.keys(portedChecks))
		if (!usedPortedChecks.has(checkId))
			throw new Error(`Stale portedChecks override: ${checkId}`);
	for (const tableName of Object.keys(pgOnlyIndexes))
		if (!usedPgOnlyIndexes.has(tableName))
			throw new Error(`Stale pgOnlyIndexes override: ${tableName}`);
	lines.push(
		`const tablesByName = new Map<string, PgTable>([${tables.map(([name]) => `[getTableName(${name}), ${name}]`).join(",")}]);`,
	);
	lines.push(`function referencedColumn(tableName: string, columnName: string): AnyPgColumn {
 const table = tablesByName.get(tableName);
 const column = table && Object.values(getColumns(table)).find(column => column.name === columnName);
 if (!column) throw new Error("Missing generated foreign key column: " + tableName + "." + columnName);
 return column;
}`);
	return { source: lines.join("\n") + "\n", review, tableCount: tables.length };
}

if (import.meta.main) {
	const generated = await generatePgSchemaSource();
	writeFileSync(
		new URL("../src/schema-pg/core.ts", import.meta.url),
		generated.source,
	);
	writeFileSync(
		new URL("../src/schema-pg/review.json", import.meta.url),
		JSON.stringify(generated.review, null, "\t") + "\n",
	);
	console.log(
		`Generated ${generated.tableCount} Postgres tables; ${generated.review.length} lane-owned constraints/expressions need review.`,
	);
}

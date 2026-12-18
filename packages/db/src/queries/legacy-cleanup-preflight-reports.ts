/**
 * Read-only Postgres counts taken before the owner-approved legacy clean-up
 * writes run (Work efa065c0): settings and policy rows (5f4c9376), column
 * tightenings and data fixes (f77380ae, 01bc41ce), identity (07aeeb7a) and
 * memory rows (964409bb). Each check is one aggregate statement. Its plan is
 * read with EXPLAIN first and the statement runs only when the planner's
 * cost stays under a fixed bound. Returns counts only, never a stored value.
 */

import { sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreStore } from "../core-store/dialect";
import { explainReportQuery } from "./report-explain";
import type { LegacyCleanupPreflightRow } from "./production-reports";

interface PreflightCheck {
	check: string;
	/** The earlier count this one is compared with, where the Work names one. */
	staleFigure?: number;
	statement: SQL;
}

/** Planner cost above which a check is refused instead of run (about 1.5 GB of heap pages). */
export const PREFLIGHT_MAX_PLAN_COST = 200_000;
const ROWS_PER_CHECK = 40;

const X402_SHORT_NETWORKS = sql`(VALUES
	('base', 'eip155:8453'),
	('base-sepolia', 'eip155:84532'),
	('ethereum', 'eip155:1'),
	('sepolia', 'eip155:11155111'),
	('solana-devnet', 'solana:devnet'),
	('solana-mainnet', 'solana:mainnet')) AS m(legacy, caip)`;

const BARE_CAPABILITY_SCOPES = sql`('mcp:tedis', 'mcp:apps', 'mcp:memory', 'mcp:skills', 'mcp:content', 'mcp:catalog', 'mcp:observe', 'mcp:messaging', 'mcp:settings')`;

const ORCHARD_PROOF_KEY = "fictional:orchard-memory-proof-20261018";

/** A decimal amount as numeric, or NULL when the stored text is not one. */
function amount(column: string): SQL {
	return sql.raw(
		`CASE WHEN ${column} ~ '^[0-9]+(\\.[0-9]+)?$' THEN ${column}::numeric END`,
	);
}

function planCost(plan: string[]): number | null {
	const match = /cost=[\d.]+\.\.([\d.]+)/.exec(plan[0] ?? "");
	return match ? Number(match[1]) : null;
}

function cell(value: unknown): string | number | boolean | null {
	if (typeof value === "bigint") return Number(value);
	if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
	if (
		typeof value === "number" ||
		typeof value === "boolean" ||
		typeof value === "string"
	)
		return value;
	return value == null ? null : String(value);
}

async function runChecks(
	db: DbQueryClient,
	checks: PreflightCheck[],
	deadline: number,
): Promise<{ rows: LegacyCleanupPreflightRow[]; complete: boolean }> {
	if (coreStore(db) !== "postgres")
		throw new Error("Legacy clean-up preflight reports read Postgres only");
	const rows: LegacyCleanupPreflightRow[] = [];
	for (const { check, staleFigure, statement } of checks) {
		const base = {
			check,
			...(staleFigure === undefined ? {} : { staleFigure }),
		};
		if (Date.now() >= deadline) {
			rows.push({ ...base, error: "deadline" });
			continue;
		}
		try {
			const cost = planCost(await explainReportQuery(db, statement));
			if (cost === null || cost > PREFLIGHT_MAX_PLAN_COST) {
				rows.push({ ...base, planCost: cost, error: "plan_cost" });
				continue;
			}
			const result = (await db.all(
				sql`${statement} LIMIT ${ROWS_PER_CHECK}`,
			)) as Array<Record<string, unknown>>;
			for (const row of result.length ? result : [{}])
				rows.push({
					...base,
					...Object.fromEntries(
						Object.entries(row).map(([key, value]) => [key, cell(value)]),
					),
					planCost: cost,
				});
		} catch (error) {
			console.warn("[production-report] preflight check failed", {
				check,
				error: String((error as { cause?: unknown })?.cause ?? error),
			});
			rows.push({ ...base, error: "read_failed" });
		}
	}
	return { rows, complete: rows.every((row) => !row.error) };
}

/** Report 1 (Work 5f4c9376): payment networks, tenant tool policies, configs, gates, approvals, board flags. */
export function settingsPolicyPreflightChecks(): PreflightCheck[] {
	const policyTwin = sql`FROM mcp_payment_policies AS p
		JOIN ${X402_SHORT_NETWORKS} ON m.legacy = p.network
		JOIN mcp_payment_policies AS c
			ON c.organization_id = p.organization_id
			AND c.tedi_id IS NOT DISTINCT FROM p.tedi_id
			AND c.app_slug IS NOT DISTINCT FROM p.app_slug
			AND c.tool_id IS NOT DISTINCT FROM p.tool_id
			AND c.currency = p.currency
			AND c.network = m.caip`;
	const legacyMax = amount("p.max_amount");
	const twinMax = amount("c.max_amount");
	const legacyTx = amount("p.max_transaction_amount");
	const twinTx = amount("c.max_transaction_amount");
	const badDescriptor = sql`(p.mount_descriptor IS NULL OR jsonb_typeof(p.mount_descriptor) <> 'object' OR coalesce(p.mount_descriptor->>'kind', '') NOT IN ('profile', 'machine', 'native_rpc'))`;
	const noPolicySet = sql`coalesce(jsonb_typeof(p.policy_set), 'null') <> 'object'`;
	const nullFence = sql`EXISTS (SELECT 1 FROM tenant_tool_policy_mount_revisions AS fence
		WHERE fence.policy_id = p.id AND fence.organization_id = p.organization_id
			AND fence.subject_key IS NULL)`;
	const legacyEffect = sql`(jsonb_typeof(p.effect->'autoApprove') = 'boolean' AND p.effect->'disposition' IS NULL)`;
	const missingFloor = (path: string) =>
		sql.raw(
			`jsonb_typeof(${path} #> '{graduationCriteria}') = 'object' AND ${path} #> '{graduationCriteria,minComplexity}' IS NULL`,
		);
	const gadgetBoard = (list: string) =>
		sql.raw(`EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${list}) = 'array' THEN ${list} ELSE '[]'::jsonb END) AS g(value)
			WHERE g.value #> '{manifest,navigation,board}' IS NOT NULL)`);
	return [
		{
			check: "mcp_payment_policies by network",
			statement: sql`SELECT p.network AS network,
				(m.legacy IS NOT NULL) AS "shortName",
				count(*)::int AS policies,
				count(*) FILTER (WHERE p.enabled)::int AS enabled
				FROM mcp_payment_policies AS p
				LEFT JOIN ${X402_SHORT_NETWORKS} ON m.legacy = p.network
				GROUP BY p.network, m.legacy ORDER BY p.network`,
		},
		{
			check: "mcp_payment_accounts by network",
			statement: sql`SELECT a.network AS network,
				(m.legacy IS NOT NULL) AS "shortName",
				count(*)::int AS accounts,
				count(*) FILTER (WHERE a.status = 'active')::int AS active
				FROM mcp_payment_accounts AS a
				LEFT JOIN ${X402_SHORT_NETWORKS} ON m.legacy = a.network
				GROUP BY a.network, m.legacy ORDER BY a.network`,
		},
		{
			check:
				"short-name mcp_payment_policies with a CAIP-2 twin, and which side has the stricter cap",
			statement: sql`SELECT count(DISTINCT p.id)::int AS "legacyWithTwin",
				count(*)::int AS pairs,
				count(*) FILTER (WHERE ${legacyMax} < ${twinMax})::int AS "maxAmountLegacyStricter",
				count(*) FILTER (WHERE ${twinMax} < ${legacyMax})::int AS "maxAmountTwinStricter",
				count(*) FILTER (WHERE ${legacyMax} = ${twinMax})::int AS "maxAmountEqual",
				count(*) FILTER (WHERE ${legacyMax} IS NULL OR ${twinMax} IS NULL)::int AS "maxAmountUnparsed",
				count(*) FILTER (WHERE p.max_transaction_amount IS NOT NULL AND (c.max_transaction_amount IS NULL OR ${legacyTx} < ${twinTx}))::int AS "perTransactionLegacyStricter",
				count(*) FILTER (WHERE c.max_transaction_amount IS NOT NULL AND (p.max_transaction_amount IS NULL OR ${twinTx} < ${legacyTx}))::int AS "perTransactionTwinStricter",
				count(*) FILTER (WHERE p.window_seconds <> c.window_seconds)::int AS "windowDiffers",
				count(*) FILTER (WHERE p.enabled <> c.enabled OR p.mode <> c.mode)::int AS "enabledOrModeDiffers"
				${policyTwin}`,
		},
		{
			check: "short-name mcp_payment_accounts with a CAIP-2 twin",
			statement: sql`SELECT count(DISTINCT a.id)::int AS "legacyWithTwin",
				count(*)::int AS pairs
				FROM mcp_payment_accounts AS a
				JOIN ${X402_SHORT_NETWORKS} ON m.legacy = a.network
				JOIN mcp_payment_accounts AS c
					ON c.organization_id = a.organization_id
					AND c.tedi_id IS NOT DISTINCT FROM a.tedi_id
					AND c.app_slug IS NOT DISTINCT FROM a.app_slug
					AND c.asset = a.asset
					AND c.public_address = a.public_address
					AND c.network = m.caip`,
		},
		{
			check: "tenant_tool_policies legacy shapes",
			statement: sql`SELECT count(*)::int AS policies,
				count(*) FILTER (WHERE p.revoked_at IS NULL)::int AS active,
				count(*) FILTER (WHERE ${noPolicySet})::int AS "missingPolicySet",
				count(*) FILTER (WHERE ${noPolicySet} AND p.revoked_at IS NULL)::int AS "missingPolicySetActive",
				count(*) FILTER (WHERE p.mount_descriptor IS NULL OR jsonb_typeof(p.mount_descriptor) <> 'object' OR p.mount_descriptor->>'kind' IS NULL)::int AS "missingMountKind",
				count(*) FILTER (WHERE ${badDescriptor})::int AS "mountKindMissingOrUnknown",
				count(*) FILTER (WHERE ${legacyEffect})::int AS "legacyAutoApproveEffect",
				count(*) FILTER (WHERE ${legacyEffect} AND p.effect->>'riskTier' = 'bounded_write' AND p.effect->>'blastRadius' = 'single_resource')::int AS "legacyAutoApproveRewritable",
				count(*) FILTER (WHERE ${legacyEffect} AND p.revoked_at IS NULL)::int AS "legacyAutoApproveActive"
				FROM tenant_tool_policies AS p`,
		},
		{
			check: "tenant_tool_policy_mount_revisions with subject_key IS NULL",
			statement: sql`SELECT count(*)::int AS fences,
				count(*) FILTER (WHERE f.retired_unknown_sequence IS NULL)::int AS "withoutRetiredSequence",
				count(DISTINCT f.policy_id)::int AS "distinctPolicyIds"
				FROM tenant_tool_policy_mount_revisions AS f
				WHERE f.subject_key IS NULL`,
		},
		{
			check: "tenant_tool_policies linked to null-subject fences",
			statement: sql`SELECT count(*)::int AS policies,
				count(*) FILTER (WHERE p.revoked_at IS NULL)::int AS active,
				count(*) FILTER (WHERE NOT ${badDescriptor} AND NOT (${noPolicySet}))::int AS "otherwiseCurrent",
				count(*) FILTER (WHERE NOT ${badDescriptor} AND NOT (${noPolicySet}) AND p.revoked_at IS NULL)::int AS "otherwiseCurrentActive"
				FROM tenant_tool_policies AS p
				WHERE ${nullFence}`,
		},
		{
			check: "user_configs at revision 0",
			statement: sql`SELECT count(*)::int AS rows FROM user_configs WHERE revision = 0`,
		},
		{
			check:
				"tedi_objectives gate_config graduationCriteria without minComplexity",
			statement: sql`SELECT count(*)::int AS rows FROM tedi_objectives WHERE ${missingFloor("gate_config")}`,
		},
		{
			check:
				"role_templates standing objectives graduationCriteria without minComplexity",
			statement: sql`SELECT count(DISTINCT t.id)::int AS templates, count(*)::int AS objectives
				FROM role_templates AS t,
					jsonb_array_elements(CASE WHEN jsonb_typeof(t.standing_objectives) = 'array' THEN t.standing_objectives ELSE '[]'::jsonb END) AS o(value)
				WHERE ${missingFloor("o.value #> '{gateConfig}'")}`,
		},
		{
			check:
				"enabled broad home.tool_write standing approvals (no tool or verb)",
			statement: sql`SELECT count(*)::int AS rules, count(DISTINCT organization_id)::int AS organizations
				FROM os_approval_rules
				WHERE enabled AND decision = 'approve' AND action_kind = 'home.tool_write'
					AND (coalesce(tool_slug, '') = '' OR coalesce(verb, '') = '')`,
		},
		{
			check: "os_gadget_revisions with navigation.board",
			statement: sql`SELECT count(*)::int AS revisions,
				count(*) FILTER (WHERE s.m #> '{navigation,work}' IS NULL AND s.m #> '{navigation,sidebar}' IS NULL)::int AS "withoutWorkOrSidebar",
				count(*) FILTER (WHERE s.current)::int AS "currentRevisions"
				FROM (
					SELECT CASE WHEN pg_input_is_valid(r.manifest, 'jsonb') THEN r.manifest::jsonb END AS m,
						EXISTS (SELECT 1 FROM os_gadgets AS g WHERE g.current_revision_id = r.id) AS current
					FROM os_gadget_revisions AS r WHERE r.manifest LIKE '%"board"%'
				) AS s
				WHERE s.m #> '{navigation,board}' IS NOT NULL`,
		},
		{
			check: "os_blueprint_revisions with a gadget navigation.board",
			statement: sql`SELECT count(*)::int AS revisions
				FROM (
					SELECT CASE WHEN pg_input_is_valid(b.definition, 'jsonb') THEN b.definition::jsonb END AS d
					FROM os_blueprint_revisions AS b WHERE b.definition LIKE '%"board"%'
				) AS s
				WHERE ${gadgetBoard("s.d -> 'gadgets'")}`,
		},
		{
			check: "policy_packs with a workOnboarding gadget navigation.board",
			statement: sql`SELECT count(*)::int AS packs FROM policy_packs AS p
				WHERE ${gadgetBoard("p.definition #> '{workOnboarding,definition,gadgets}'")}`,
		},
	];
}

/** Column tightenings approved on f77380ae: the table, the column and what a violating row holds. */
const TIGHTENINGS = [
	["competency_observations", "evaluator_type", "null"],
	["learning_improvement_proposals", "certification_evidence_refs", "nonempty"],
	["harness_versions", "org_id", "null"],
	["trace_bundles", "org_id", "null"],
	["harness_eval_results", "org_id", "null"],
	["harness_eval_runs", "org_id", "null"],
	["users", "updated_at", "null"],
	["tenant_bundles", "deployed_at", "null"],
	["runtime_profiles", "published_at", "null"],
	["policy_packs", "published_at", "null"],
	["workspace_template_sets", "published_at", "null"],
] as const;

/**
 * Report 2 (Work f77380ae F1, 01bc41ce): rows that would violate each approved
 * tightening, and the rows each approved data fix rewrites. A column already
 * NOT NULL or already dropped reports its state from the catalog instead.
 */
export async function columnFixPreflightChecks(
	db: DbQueryClient,
): Promise<{ columns: LegacyCleanupPreflightRow[]; checks: PreflightCheck[] }> {
	const catalog =
		(await db.all(sql`SELECT table_name, column_name, is_nullable, data_type
		FROM information_schema.columns
		WHERE table_schema = current_schema()
			AND (table_name::text, column_name::text) IN (${sql.join(
				TIGHTENINGS.map(([table, column]) => sql`(${table}, ${column})`),
				sql`, `,
			)})`)) as Array<{
			table_name: string;
			column_name: string;
			is_nullable: string;
			data_type: string;
		}>;
	const columns: LegacyCleanupPreflightRow[] = [];
	const checks: PreflightCheck[] = [];
	for (const [table, column, violation] of TIGHTENINGS) {
		const found = catalog.find(
			(row) => row.table_name === table && row.column_name === column,
		);
		const check = `${table}.${column} ${violation === "null" ? "NULL" : "non-empty"} (tightening)`;
		if (!found) {
			columns.push({ check, staleFigure: 0, columnState: "dropped" });
			continue;
		}
		if (violation === "null" && found.is_nullable === "NO") {
			columns.push({ check, staleFigure: 0, columnState: "not_null", rows: 0 });
			continue;
		}
		const ref = sql`${sql.identifier(table)}.${sql.identifier(column)}`;
		const where =
			violation === "null"
				? sql`${ref} IS NULL`
				: found.data_type === "jsonb"
					? sql`jsonb_typeof(${ref}) = 'array' AND jsonb_array_length(${ref}) > 0`
					: sql`coalesce(${ref}::text, '') NOT IN ('', '[]')`;
		checks.push({
			check,
			staleFigure: 0,
			statement: sql`SELECT ${violation === "null" ? "nullable" : "present"}::text AS "columnState", count(*)::int AS rows FROM ${sql.identifier(table)} WHERE ${where}`,
		});
	}
	checks.push(
		{
			check: "failed agent_session_events with an inline body",
			staleFigure: 1173,
			statement: sql`SELECT count(*)::int AS rows FROM agent_session_events
				WHERE status = 'failed' AND body_r2_key IS NULL`,
		},
		{
			check: "agent_session_events with an inline body (any status)",
			statement: sql`SELECT count(*)::int AS rows,
				count(*) FILTER (WHERE status = 'processed' AND body_archived_at IS NULL)::int AS "processedUnarchived"
				FROM agent_session_events WHERE body_r2_key IS NULL`,
		},
		{
			check: "organizations without a boolean features.os",
			staleFigure: 30,
			statement: sql`SELECT count(*)::int AS rows FROM organizations
				WHERE coalesce(jsonb_typeof(features -> 'os'), '') <> 'boolean'`,
		},
		{
			check: "work_attempts.external_session_key without a harness prefix",
			staleFigure: 1936,
			statement: sql`SELECT count(*)::int AS rows,
				count(*) FILTER (WHERE executor_type = 'external_agent')::int AS "externalAgent",
				count(*) FILTER (WHERE finished_at IS NULL)::int AS unfinished
				FROM work_attempts
				WHERE external_session_key IS NOT NULL AND position(':' in external_session_key) = 0`,
		},
		{
			check: "external_agent_sessions.external_session_key without a prefix",
			staleFigure: 6,
			statement: sql`SELECT count(*)::int AS rows FROM external_agent_sessions
				WHERE position(':' in external_session_key) = 0`,
		},
		{
			check: "users.id that is not a UUID",
			staleFigure: 14,
			statement: sql`SELECT count(*)::int AS rows FROM users
				WHERE id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
		},
		{
			check: "cms_sites.custom_domain without a domain claim",
			staleFigure: 1,
			statement: sql`SELECT count(*)::int AS rows FROM cms_sites AS s
				WHERE s.custom_domain IS NOT NULL
					AND NOT EXISTS (SELECT 1 FROM cms_domain_claims AS c WHERE c.hostname = s.custom_domain)`,
		},
	);
	return { columns, checks };
}

/** Report 3 (Work 07aeeb7a F1-F3): bare capability scopes, api_key bindings and scope ceilings. */
export function identityPreflightChecks(now: Date): PreflightCheck[] {
	const since = new Date(now.getTime() - 30 * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const scopes = sql`FROM apps AS a,
		jsonb_each(CASE WHEN jsonb_typeof(a.metadata #> '{mcpConfig,toolScopes}') = 'object' THEN a.metadata #> '{mcpConfig,toolScopes}' ELSE '{}'::jsonb END) AS e(tool, value),
		jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.value) = 'array' THEN e.value ELSE '[]'::jsonb END) AS s(scope)`;
	const noCeiling = sql`coalesce(jsonb_typeof(p.metadata -> 'allowedScopes'), '') <> 'array' AND coalesce(jsonb_typeof(p.metadata -> 'platform'), '') <> 'string'`;
	return [
		{
			check:
				"apps whose mcpConfig.toolScopes holds one of the nine bare mcp:<area> scopes",
			staleFigure: 22,
			statement: sql`SELECT count(DISTINCT a.id)::int AS apps,
				count(DISTINCT (a.id, e.tool))::int AS entries,
				count(*)::int AS "scopeValues",
				count(DISTINCT a.organization_id)::int AS organizations
				${scopes} WHERE s.scope IN ${BARE_CAPABILITY_SCOPES}`,
		},
		{
			check:
				"apps whose mcpConfig.toolScopes holds another bare mcp:<word> scope",
			statement: sql`SELECT count(DISTINCT a.id)::int AS apps, count(*)::int AS "scopeValues"
				${scopes} WHERE s.scope ~ '^mcp:[a-z_-]+$' AND s.scope NOT IN ${BARE_CAPABILITY_SCOPES}`,
		},
		{
			check: "active api_key principals by bound key last use",
			staleFigure: 41,
			statement: sql`SELECT count(*)::int AS active,
				count(*) FILTER (WHERE k.id IS NULL)::int AS "noKeyRow",
				count(*) FILTER (WHERE k.id IS NOT NULL AND k.revoked_at IS NULL AND coalesce(k.status, 'active') = 'active')::int AS "liveKey",
				count(*) FILTER (WHERE left(k.last_used_at, 10) >= ${since})::int AS "usedWithin30Days",
				count(*) FILTER (WHERE left(k.last_used_at, 10) < ${since})::int AS "usedOlder",
				count(*) FILTER (WHERE k.id IS NOT NULL AND k.last_used_at IS NULL)::int AS "neverUsed",
				count(*) FILTER (WHERE left(k.last_used_at, 10) >= ${since} AND k.revoked_at IS NULL AND coalesce(k.status, 'active') = 'active')::int AS "liveKeyUsedWithin30Days"
				FROM external_agent_principals AS p
				LEFT JOIN api_keys AS k ON k.id = p.credential_binding_id AND k.organization_id = p.organization_id
				WHERE p.credential_binding_type = 'api_key' AND p.status = 'active'`,
		},
		{
			check: "external_agent_principals by binding and status",
			statement: sql`SELECT p.credential_binding_type AS binding, p.status AS status,
				count(*)::int AS principals,
				count(*) FILTER (WHERE ${noCeiling})::int AS "withoutScopeCeiling"
				FROM external_agent_principals AS p
				GROUP BY p.credential_binding_type, p.status
				ORDER BY p.credential_binding_type, p.status`,
		},
	];
}

/** Report 4 (Work 964409bb): the orchard proof facts the browse filter hides, and duplicate muscle memory. */
export function memoryPreflightChecks(): PreflightCheck[] {
	const prefix = `${ORCHARD_PROOF_KEY}:`;
	const topic = sql`strpos(coalesce(f.topic_key, '') || ':', ${prefix}) = 1`;
	const entity = sql`strpos(coalesce(f.metadata #>> '{consolidation,entityKey}', '') || ':', ${prefix}) = 1`;
	const unsuffixed = sql`(coalesce(f.topic_key, '') = ${ORCHARD_PROOF_KEY} OR coalesce(f.metadata #>> '{consolidation,entityKey}', '') = ${ORCHARD_PROOF_KEY})`;
	return [
		{
			check: "memory_facts matching the orchard proof browse filter",
			staleFigure: 35,
			statement: sql`SELECT count(*)::int AS facts,
				count(*) FILTER (WHERE f.archived_at IS NULL)::int AS unarchived,
				count(*) FILTER (WHERE ${unsuffixed})::int AS unsuffixed,
				count(*) FILTER (WHERE ${unsuffixed} AND f.archived_at IS NULL)::int AS "unsuffixedUnarchived",
				count(*) FILTER (WHERE NOT ${unsuffixed})::int AS suffixed,
				count(*) FILTER (WHERE NOT ${unsuffixed} AND f.archived_at IS NULL)::int AS "suffixedUnarchived",
				count(*) FILTER (WHERE ${topic})::int AS "byTopicKey",
				count(*) FILTER (WHERE ${entity})::int AS "byEntityKey",
				count(*) FILTER (WHERE left(f.created_at, 10) >= '2026-12-15')::int AS "createdSince15Dec",
				count(DISTINCT f.organization_id)::int AS organizations,
				(SELECT count(*)::int FROM memory_entity_mentions AS mention
					WHERE mention.source_fact_id IN (SELECT f2.id FROM memory_facts AS f2
						WHERE strpos(coalesce(f2.topic_key, '') || ':', ${prefix}) = 1
							OR strpos(coalesce(f2.metadata #>> '{consolidation,entityKey}', '') || ':', ${prefix}) = 1)) AS "linkedEntityMentions"
				FROM memory_facts AS f
				WHERE ${topic} OR ${entity}`,
		},
		{
			check: "tedi_muscle_memory duplicate (tedi_id, name) groups",
			staleFigure: 1,
			statement: sql`SELECT count(*)::int AS groups, coalesce(sum(d.rows), 0)::int AS rows
				FROM (SELECT count(*) AS rows FROM tedi_muscle_memory
					GROUP BY tedi_id, name HAVING count(*) > 1) AS d`,
		},
	];
}

export function readSettingsPolicyPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, settingsPolicyPreflightChecks(), input.deadline);
}

export async function readColumnFixPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	if (coreStore(db) !== "postgres")
		throw new Error("Legacy clean-up preflight reports read Postgres only");
	const { columns, checks } = await columnFixPreflightChecks(db);
	const counted = await runChecks(db, checks, input.deadline);
	return {
		rows: [...columns, ...counted.rows],
		complete: counted.complete,
	};
}

export function readIdentityPreflight(
	db: DbQueryClient,
	input: { deadline: number; now: Date },
) {
	return runChecks(db, identityPreflightChecks(input.now), input.deadline);
}

export function readMemoryPreflight(
	db: DbQueryClient,
	input: { deadline: number },
) {
	return runChecks(db, memoryPreflightChecks(), input.deadline);
}

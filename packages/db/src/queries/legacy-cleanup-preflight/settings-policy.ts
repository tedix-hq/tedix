import { sql, type SQL } from "drizzle-orm";
import type { PreflightCheck } from "./types";

const X402_SHORT_NETWORKS = sql`(VALUES
	('base', 'eip155:8453'),
	('base-sepolia', 'eip155:84532'),
	('ethereum', 'eip155:1'),
	('sepolia', 'eip155:11155111'),
	('solana-devnet', 'solana:devnet'),
	('solana-mainnet', 'solana:mainnet')) AS m(legacy, caip)`;

/** A decimal amount as numeric, or NULL when the stored text is not one. */
function amount(column: string): SQL {
	return sql.raw(
		`CASE WHEN ${column} ~ '^[0-9]+(\\.[0-9]+)?$' THEN ${column}::numeric END`,
	);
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
				count(*) FILTER (WHERE p.enabled)::int AS enabled,
				count(*) FILTER (WHERE p.enabled AND p.mode = 'enforce'
					AND p.window_seconds > 0 AND ${legacyMax} IS NOT NULL)::int AS "enabledWithEnforcedWindowCap",
				count(*) FILTER (WHERE p.enabled AND p.mode = 'enforce'
					AND ${legacyTx} IS NOT NULL)::int AS "enabledWithEnforcedTransactionCap",
				count(*) FILTER (WHERE p.max_transaction_amount IS NOT NULL
					AND ${legacyTx} IS NULL)::int AS "unparsedTransactionCaps"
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
			check: "tenant_tool_policy_mount_revisions with subject_key IS NOT NULL",
			statement: sql`SELECT count(*)::int AS fences,
				count(*) FILTER (WHERE f.retired_unknown_sequence IS NOT NULL)::int AS "withRetiredSequence"
				FROM tenant_tool_policy_mount_revisions AS f
				WHERE f.subject_key IS NOT NULL`,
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

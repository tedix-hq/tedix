import { sql, type SQL } from "drizzle-orm";
import { withinStatementBudget } from "../core-store/statement-budget";
import type { DbQueryClient } from "../query-client";
import { pgTextArray } from "../core-store/pg-sql";

/** Saved definitions that can call or select a tool, and the columns to read. */
const SOURCES: readonly {
	table: string;
	columns: readonly string[];
	where?: SQL;
}[] = [
	{
		table: "skill_entries",
		columns: [
			"content",
			"files",
			"tool_ids",
			"mcp_app_bindings",
			"preconditions",
		],
	},
	{ table: "skill_workflow_sources", columns: ["workflow_source"] },
	{ table: "skill_schedules", columns: ["params"] },
	{ table: "provider_event_subscriptions", columns: ["execution_tool_id"] },
	{ table: "apps", columns: ["metadata", "gating_metadata"] },
	{
		table: "app_tools",
		columns: ["config", "meta", "output_template"],
		where: sql`s.app_id <> (SELECT id FROM apps WHERE slug = 'tedix' ORDER BY id LIMIT 1)`,
	},
	{
		table: "tenant_tool_policies",
		columns: ["tool_row_id", "mounted_tool_id", "policy_set"],
	},
	{
		table: "tedis",
		columns: ["tool_policy", "mcp_capability_profile", "personality"],
	},
	{ table: "tedi_muscle_memory", columns: ["description", "code_module"] },
	{ table: "role_templates", columns: ["capability_profile", "persona"] },
	{ table: "runtime_profiles", columns: ["config"] },
	{ table: "policy_packs", columns: ["definition"] },
	{ table: "workspace_template_sets", columns: ["templates"] },
	{ table: "os_approval_rules", columns: ["tool_slug"] },
	{ table: "mcp_tool_approval_grants", columns: ["tool_id"] },
	{ table: "mcp_payment_policies", columns: ["tool_id", "allowed_tools"] },
	{ table: "mcp_consent_grants", columns: ["selected_tools"] },
	{ table: "os_gadget_revisions", columns: ["manifest"] },
	{ table: "os_blueprint_revisions", columns: ["definition"] },
	{ table: "os_gadget_code", columns: ["files"] },
	{ table: "os_gadget_code_blobs", columns: ["files"] },
];

/** ProductionReportRowSchema allows this many strings in one cell. */
const NAMES_PER_ROW = 200;
const SOURCE_BUDGET_MS = 8_000;
/** A snake_case name (a mount prefix ends at `__`), or a tool row's id. */
const TOKEN =
	"[a-z][a-z0-9]*(?:_[a-z0-9]+)+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export type StoredToolReferenceRow = {
	table: string;
	/** Rows read; null when the table could not be read. */
	scanned: number | null;
	/** `name rows` for each Tedix tool the table names. */
	tools: string[];
	error?: "read_failed";
};

/**
 * Which Tedix tools saved definitions name, by tool name or tool row id. A
 * tool nobody called lately can still be in a skill that runs once a quarter,
 * and deleting a tool row also deletes the policies attached to it. Returns
 * the names of Tedix's own tools and row counts, nothing of the definitions.
 */
export async function readStoredToolReferences(
	db: DbQueryClient,
	input: { names: readonly string[]; cursor?: string; deadline: number },
): Promise<{
	rows: StoredToolReferenceRow[];
	complete: boolean;
	nextCursor: string | null;
}> {
	const rows: StoredToolReferenceRow[] = [];
	const singleWordNames = input.names
		.filter((name) => /^[a-z][a-z0-9]*$/.test(name))
		.join("|");
	// Consume the mount separator outside the capture instead of using
	// lookbehind, which slows scans of long workflow and app definitions.
	const tokenPattern = singleWordNames.length
		? `(${TOKEN})|(?:\\m|__)(${singleWordNames})\\M`
		: `(${TOKEN})`;
	const start = Number(input.cursor ?? 0);
	if (!Number.isSafeInteger(start) || start < 0 || start >= SOURCES.length)
		throw new Error("Invalid cursor");
	for (let index = start; index < SOURCES.length; index++) {
		const source = SOURCES[index]!;
		const left = input.deadline - Date.now();
		if (index > start && left < SOURCE_BUDGET_MS)
			return { rows, complete: false, nextCursor: String(index) };
		const { table } = source;
		const text = sql.join(
			source.columns.map(
				(column) => sql`coalesce(s.${sql.identifier(column)}::text, '')`,
			),
			sql` || ' ' || `,
		);
		try {
			const found = await withinStatementBudget(
				db,
				db
					.select({
						name: sql<string | null>`name`,
						total: sql<number>`total`,
					})
					.from(
						sql`(WITH known AS (
							SELECT t.tool_id AS token, t.tool_id AS name FROM app_tools t
								WHERE t.app_id = (SELECT id FROM apps WHERE slug = 'tedix' ORDER BY id LIMIT 1)
							UNION SELECT t.id::text, t.tool_id FROM app_tools t
								WHERE t.app_id = (SELECT id FROM apps WHERE slug = 'tedix' ORDER BY id LIMIT 1)
							UNION SELECT n, n FROM unnest(${pgTextArray(input.names)}::text[]) AS n
						), source AS MATERIALIZED (
							SELECT row_number() OVER () AS row, ${text} AS body
							FROM ${sql.identifier(table)} AS s
							WHERE ${source.where ?? sql`true`}
						), tokens AS (
							SELECT DISTINCT source.row, coalesce(m[1], m[2]) AS token
							FROM source, regexp_matches(source.body, ${tokenPattern}, 'g') AS m
						)
						SELECT known.name, count(DISTINCT tokens.row)::int AS total
							FROM tokens JOIN known USING (token) GROUP BY known.name
						UNION ALL SELECT NULL, count(*)::int FROM source) AS found`,
					),
				Math.min(SOURCE_BUDGET_MS, left),
			);
			const tools = found
				.filter((row) => row.name !== null)
				.map((row) => `${row.name} ${row.total}`)
				.sort();
			const scanned = found.find((row) => row.name === null)?.total ?? null;
			for (let at = 0; at === 0 || at < tools.length; at += NAMES_PER_ROW)
				rows.push({
					table,
					scanned,
					tools: tools.slice(at, at + NAMES_PER_ROW),
				});
		} catch (error) {
			console.warn("[production-report] stored tool reference read failed", {
				table,
				error: String((error as { cause?: unknown })?.cause ?? error),
			});
			rows.push({ table, scanned: null, tools: [], error: "read_failed" });
		}
	}
	return {
		rows,
		complete: rows.every((row) => !row.error),
		nextCursor: null,
	};
}

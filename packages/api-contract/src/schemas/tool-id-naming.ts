import * as z from "zod";

// =============================================================================
// TOOL ID NAMING
// =============================================================================

/**
 * All `app_tools.tool_id` names are verb-first snake_case (CLAUDE.md
 * "MCP Tool Naming"): `list_skills`, `run_skill_workflow`. tool_id is a D1
 * row, so no static lint can see it — this is the single source of truth for
 * the naming rule, reused by the state-aware `apps/api` write validation.
 * A schema cannot decide whether a non-conforming id is a grandfathered D1
 * row, so `ToolIdSchema` expresses the rule while the router decides whether
 * to enforce or warn after checking the existing app/tool key.
 */
export const TOOL_ID_SNAKE_CASE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/**
 * Approved leading verbs, derived from the surveyed well-named tools across
 * `apps/mcp` tool definitions, the platform-operator tool map, and the oRPC
 * projection surface. Extend deliberately when a genuinely new verb is needed
 * — never by renaming a noun into this list.
 */
export const TOOL_ID_LEADING_VERBS: ReadonlySet<string> = new Set([
	"activate",
	"add",
	"analyze",
	"apply",
	"approve",
	"archive",
	"ask",
	"assign",
	"attach",
	"attribute",
	"audit",
	"backfill",
	"cancel",
	"capture",
	"check",
	"claim",
	"clone",
	"close",
	"commit",
	"compare",
	"complete",
	"compose",
	"configure",
	"create",
	"decide",
	"decommission",
	"delete",
	"diff",
	"disable",
	"discover",
	"drain",
	"echo",
	"edit",
	"enable",
	"end",
	"evaluate",
	"execute",
	"export",
	"fetch",
	"file",
	"find",
	"generate",
	"get",
	"greet",
	"heartbeat",
	"improve",
	"initiate",
	"inspect",
	"install",
	"instantiate",
	"join",
	"link",
	"list",
	"load",
	"manage",
	"mine",
	"open",
	"patch",
	"pause",
	"pin",
	"preflight",
	"preview",
	"promote",
	"propagate",
	"propose",
	"provision",
	"publish",
	"quarantine",
	"query",
	"read",
	"reconcile",
	"record",
	"register",
	"reject",
	"release",
	"remove",
	"rename",
	"reorder",
	"repair",
	"replace",
	"report",
	"request",
	"research",
	"reset",
	"respond",
	"restart",
	"restore",
	"resume",
	"retire",
	"retry",
	"review",
	"revise",
	"revoke",
	"rotate",
	"run",
	"save",
	"search",
	"send",
	"set",
	"settle",
	"show",
	"start",
	"steer",
	"stop",
	"store",
	"submit",
	"summarize",
	"sweep",
	"sync",
	"synthesize",
	"touch",
	"trigger",
	"unlink",
	"update",
	"upload",
	"upsert",
	"validate",
	"verify",
	"wait",
	"wake",
	"write",
]);

/**
 * Noun prefixes allowed ONLY for multi-product disambiguation (CLAUDE.md
 * "MCP Tool Naming": `gmail_send`, `workers_builds_list_builds`). An id may
 * lead with one of these when the remainder is itself verb-first
 * (`gmail_send`, `workers_builds_list_builds`). This is an exact allowlist —
 * a new product namespace gets added here deliberately, never inferred — so
 * plain noun-first ids (`apps_list`) stay rejected.
 */
export const TOOL_ID_NAMESPACE_PREFIXES: ReadonlySet<string> = new Set([
	"gmail",
	"workers_builds",
]);

/**
 * Returns the human-readable naming violation for a tool id, or null when the
 * id conforms. Kept as a plain function so non-zod layers share the exact same
 * verdict. Grandfathering is deliberately state-aware in apps/api: production
 * contains generated upstream ids, and a static exception list would reject
 * an existing row as soon as a later import introduced another upstream id.
 */
export function getToolIdNamingViolation(toolId: string): string | null {
	if (!TOOL_ID_SNAKE_CASE_RE.test(toolId)) {
		return `"${toolId}" is not snake_case — tool ids are lowercase letters, digits, and single underscores, like list_skills or run_skill_workflow (CLAUDE.md "MCP Tool Naming")`;
	}
	const leadingToken = toolId.split("_", 1)[0] ?? toolId;
	if (TOOL_ID_LEADING_VERBS.has(leadingToken)) return null;
	for (const prefix of TOOL_ID_NAMESPACE_PREFIXES) {
		if (!toolId.startsWith(`${prefix}_`)) continue;
		const remainder = toolId.slice(prefix.length + 1);
		const remainderVerb = remainder.split("_", 1)[0] ?? remainder;
		if (TOOL_ID_LEADING_VERBS.has(remainderVerb)) return null;
	}
	return `"${toolId}" is not verb-first — lead with an approved verb (list, get, create, update, delete, record, run, ...) like list_skills or run_skill_workflow. Noun prefixes are reserved for multi-product disambiguation (gmail_send) via TOOL_ID_NAMESPACE_PREFIXES; a genuinely new verb or product namespace belongs in the allowlists in @tedix/api-contract/schemas/tool-id-naming, added deliberately (CLAUDE.md "MCP Tool Naming")`;
}

/**
 * Strict schema for a newly named `app_tools.tool_id`. Create/upsert contracts
 * keep the transport shape as a bounded string because only the API router can
 * distinguish a new id from an existing grandfathered D1 row.
 */
export const ToolIdSchema = z
	.string()
	.min(1)
	.max(100)
	.superRefine((toolId, ctx) => {
		const violation = getToolIdNamingViolation(toolId);
		if (violation) {
			ctx.addIssue({ code: "custom", message: violation });
		}
	});

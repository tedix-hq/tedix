import type { DelegationCapabilityPlan } from "@tedix/api-contract/schemas/kernel-delegation";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import {
	discoveryRows,
	preflightReadError,
	resolveCodeModeResultHandle,
	retryPreflightRead,
} from "./code-mode-preflight-results";

const NATIVE_SOURCE_TOOLS = new Set(["clone_repo", "repo_load"]);

/**
 * Native source research runs on one of two filesystems: a prepared computer
 * checkout, or the scratch workspace that the plan's clone_repo/repo_load fill
 * with selected paths. Scratch tools only work while no computer is selected,
 * so an unselected computer is not a missing checkout when the plan grants them.
 */
export function assertNativeResearchCheckout(
	plan: DelegationCapabilityPlan | undefined,
	environment: { ready: boolean; preparation: string } | undefined,
): void {
	if (!plan?.requiredCapabilities.includes("repository.read")) return;
	if (
		!environment &&
		plan.allowedToolIds.some((id) => NATIVE_SOURCE_TOOLS.has(id))
	)
		return;
	if (!environment?.ready || environment.preparation !== "repository")
		throw new Error(
			"Delegation preflight failed: empty or unready native repository checkout. Source research cannot run here; return to Home for a prepared checkout or bounded source selection (large repositories may be too_large_for_native). No clone or workstation setup was attempted",
		);
}

const PREFLIGHT_RETRY_DELAYS_MS = [1_500, 4_000];

/** Read metadata with the child's own credential; discovery never grants access. */
export async function preflightDelegationTools(
	plan: DelegationCapabilityPlan | undefined,
	execute: (code: string) => Promise<unknown>,
	retryDelaysMs: readonly number[] = PREFLIGHT_RETRY_DELAYS_MS,
): Promise<string[]> {
	if (!plan) return [];
	if (plan.missingCapabilities.length)
		throw new Error(
			`Delegation preflight failed: missing capabilities ${plan.missingCapabilities.join(", ")}; return to Home without inference or setup`,
		);
	const callables = [
		...new Set(plan.allowedToolIds.filter((id) => id.includes("."))),
	];
	if (!callables.length) return [];
	if (
		callables.length > 16 ||
		callables.some((id) => !/^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/.test(id))
	)
		throw new Error(
			"Delegation preflight failed: invalid or excessive required callables",
		);
	const code = `async () => await Promise.all(${codeModeLiteral(callables)}.map(async (callable) => { const row = await discover.describe(callable); return { callable: row.callable, authorized: row.authorized, missingScopes: row.missingScopes, requiresEmbeddedSession: row.requiresEmbeddedSession, parameters: row.parameters }; }))`;
	let result: unknown;
	try {
		result = await retryPreflightRead(() => execute(code), retryDelaysMs);
	} catch (error) {
		throw preflightReadError(
			error instanceof Error ? error.message : String(error),
		);
	}
	let resolved: unknown;
	try {
		resolved = await retryPreflightRead(
			() => resolveCodeModeResultHandle(result, execute),
			retryDelaysMs,
		);
	} catch (error) {
		throw new Error(
			`Delegation preflight failed: tool authority result could not be read (${(error instanceof Error ? error.message : String(error)).slice(0, 200)}); return to Home`,
		);
	}
	const rows = discoveryRows(resolved);
	if (!rows)
		throw new Error(
			`Delegation preflight failed: tool authority could not be verified (${typeof result}${result && typeof result === "object" ? ` keys=${Object.keys(result).slice(0, 6).join(",").slice(0, 200)}` : ""}); return to Home`,
		);
	return callables.map((callable) => {
		const row = rows.find(
			(value): value is Record<string, unknown> =>
				!!value &&
				typeof value === "object" &&
				"callable" in value &&
				value.callable === callable,
		);
		if (
			!row ||
			row.authorized !== true ||
			!row.parameters ||
			typeof row.parameters !== "object"
		)
			throw new Error(
				`Delegation preflight failed: ${callable} is unavailable or unauthorized; missing scopes: ${Array.isArray(row?.missingScopes) ? row.missingScopes.join(", ") : "unverified"}. No scopes were added; return to Home`,
			);
		if (row.requiresEmbeddedSession === true)
			throw new Error(
				`Delegation preflight failed: ${callable} reaches its tenant connection only through the provider's embedded assistant, which carries the signed-in host user's delegation. A delegated tedi cannot borrow that credential, so no rounds were run. Return to Home and tell the person to ask this question in the embedded assistant`,
			);
		return compactToolSchema(callable, row.parameters);
	});
}

/** One callable's schema in the prompt; 16 callables at this cap still fit the turn. */
export const TOOL_SCHEMA_CHAR_CAP = 16_000;

const SCHEMA_ANNOTATION_KEYS = new Set([
	"description",
	"title",
	"examples",
	"pattern",
	"default",
	"$comment",
]);

function stripSchemaAnnotations(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripSchemaAnnotations);
	if (!value || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		if (SCHEMA_ANNOTATION_KEYS.has(key)) continue;
		out[key] = stripSchemaAnnotations(child);
	}
	return out;
}

/** Nodes below `maxDepth` keep only their type; `$ref` targets become open objects. */
function pruneSchemaDepth(
	value: unknown,
	maxDepth: number,
	depth = 0,
): unknown {
	if (Array.isArray(value))
		return value.map((item) => pruneSchemaDepth(item, maxDepth, depth));
	if (!value || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	if (typeof record.$ref === "string") return { type: "object" };
	if (depth >= maxDepth) {
		return typeof record.type === "string"
			? { type: record.type, truncated: true }
			: { truncated: true };
	}
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(record)) {
		if (key === "$defs" || key === "definitions") continue;
		out[key] = pruneSchemaDepth(child, maxDepth, depth + 1);
	}
	return out;
}

/**
 * Render one callable's input schema for the delegated prompt without ever
 * failing the turn on size. The full `create_os_output` schema measured
 * 16,704 characters on 2026-11-04 (its document/sheet/presentation content
 * union alone 14,747), which failed two tenant delegations at preflight after
 * ten minutes with no tool run (runs 30ba6932, 22f5429b). Annotations go
 * first, then nesting depth, and the last resort keeps the top-level shape
 * with a note that the full schema is one `tedix_mcp_search_tools` call away.
 */
export function compactToolSchema(
	callable: string,
	parameters: unknown,
	cap = TOOL_SCHEMA_CHAR_CAP,
): string {
	const render = (value: unknown) =>
		JSON.stringify({ callable, parameters: value });
	const full = render(parameters);
	if (full.length <= cap) return full;
	const stripped = stripSchemaAnnotations(parameters);
	const strippedText = render(stripped);
	if (strippedText.length <= cap) return strippedText;
	for (const maxDepth of [8, 6, 4, 3, 2]) {
		const pruned = render(pruneSchemaDepth(stripped, maxDepth));
		if (pruned.length <= cap) return pruned;
	}
	const record =
		stripped && typeof stripped === "object" && !Array.isArray(stripped)
			? (stripped as Record<string, unknown>)
			: {};
	const properties = nonNullObject(record.properties);
	return render({
		type: "object",
		...(Array.isArray(record.required) ? { required: record.required } : {}),
		properties: Object.fromEntries(
			Object.entries(properties).map(([key, child]) => {
				const type = nonNullObject(child).type;
				return [key, typeof type === "string" ? { type } : {}];
			}),
		),
		note: `Input schema truncated to its top-level fields; read the full shape with tedix_mcp_search_tools before calling ${callable}`,
	});
}

function nonNullObject(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

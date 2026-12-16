import { splitCallable } from "./codemode-catalog-entries";

/**
 * Token-overlap score between a missed tool name and an existing callable.
 * "list_skills" vs "skills.list_by_app_skills" → tokens {list, skills} vs
 * {skills, list, by, app} → overlap 2 / max 4 = 0.5.
 */
function scoreCallableMatch(missed: string, candidate: string): number {
	const missedTokens = new Set(
		missed.toLowerCase().split(/[._]+/).filter(Boolean),
	);
	const candidateTokens = new Set(
		candidate.toLowerCase().split(/[._]+/).filter(Boolean),
	);
	if (missedTokens.size === 0 || candidateTokens.size === 0) return 0;
	let overlap = 0;
	for (const token of missedTokens) {
		if (candidateTokens.has(token)) overlap += 1;
	}
	return overlap / Math.max(missedTokens.size, candidateTokens.size);
}

/** Top callables most similar to a missed tool name (token overlap ≥ ~1/3). */
function findClosestCallables(
	missed: string,
	callables: readonly string[],
	limit = 5,
): string[] {
	const missedTool = splitCallable(missed).tool;
	return callables
		.filter((callable) => splitCallable(callable).tool !== missedTool)
		.map((callable) => ({
			callable,
			score: scoreCallableMatch(missed, callable),
		}))
		.filter((entry) => entry.score >= 0.34)
		.sort((a, b) => b.score - a.score)
		.slice(0, limit)
		.map((entry) => entry.callable);
}

const TOOL_NOT_FOUND_PATTERN = /Tool "([^"]+)" not found/;

/**
 * Enrich upstream's bare `Tool "X" not found` execution error with the
 * closest existing callables so the model self-corrects in one round trip
 * instead of retrying guessed name variants. Zero static context cost —
 * suggestions only ship when a guess misses.
 */
export function enrichToolNotFoundError(
	error: string,
	callables: readonly string[] | (() => readonly string[]),
): string {
	const match = error.match(TOOL_NOT_FOUND_PATTERN);
	if (!match?.[1]) return error;
	const missed = match[1];
	const closest = findClosestCallables(
		missed,
		typeof callables === "function" ? callables() : callables,
	);
	const suggestions =
		closest.length > 0 ? ` Closest callables: ${closest.join(", ")}.` : "";
	return `${error}.${suggestions} Run discover.search({ query: "${missed.replace(/_/g, " ")}" }) and call the returned callable exactly.`;
}

const NOT_DEFINED_PATTERN = /\b([A-Za-z_$][\w$]*) is not defined\b/;

/**
 * Explain a missing binding that matches the gateway's potential namespaces.
 * That inventory does not prove exposure: explicit tool filters can exclude
 * every tool in a namespace, and upstream resolution can also fail. These
 * inputs identify neither cause, so report only the observed missing binding
 * and direct the caller to discovery on the current organization target.
 */
export function enrichUnmountedNamespaceError(
	error: string,
	knownNamespaces: ReadonlySet<string>,
	mountedNamespaces: ReadonlySet<string>,
	requestedNamespaces: ReadonlySet<string> | null,
): string {
	const missing = error.match(NOT_DEFINED_PATTERN)?.[1];
	if (!missing) return error;
	if (mountedNamespaces.has(missing)) return error;
	if (!knownNamespaces.has(missing)) return error;
	// Extraction is a regex over `ns.tool(` call sites: it sees `ns.tool(...)`
	// and `ns["tool"](...)`, but not `ns[variable](...)`. A snippet that reaches
	// a namespace dynamically therefore never asks for it, so no hydration is
	// even attempted and retrying is futile — a deterministic miss, not a flake.
	if (requestedNamespaces && !requestedNamespaces.has(missing)) {
		return `${error}. Namespace "${missing}" is unavailable in this request, and your snippet never requested it: namespace hydration uses literal \`ns.tool(args)\` call sites, and computed access like \`ns[variable](args)\` is invisible to that scan. Use discover.search on the current organization target to confirm exposure, then call the returned callable literally.`;
	}
	return `${error}. Namespace "${missing}" is unavailable in this request. The potential namespace inventory does not establish tool exposure or the cause of the missing binding. Use discover.search on the current organization target to find an exposed callable. This result does not establish an upstream failure or missing organization membership.`;
}

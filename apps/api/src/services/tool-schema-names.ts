import type { ResolvedContractEndpoint } from "@tedix/api-contract/utils/contract-routers";

export function snakeCase(value: string): string {
	return value
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/[^a-zA-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toLowerCase();
}

export function titleFromToolId(toolId: string): string {
	return toolId
		.split("_")
		.filter(Boolean)
		.map((part) => {
			const label =
				part === "gadget" ? "app" : part === "gadgets" ? "apps" : part;
			return label.charAt(0).toUpperCase() + label.slice(1);
		})
		.join(" ");
}

/**
 * Prepositions that signal the procedure name carries a qualifier rather than a
 * concrete object (e.g. `list_by_app`, `get_for_mcp`). When proc is verb +
 * preposition phrase, the router becomes the object slotted after the verb:
 * `list_by_app` (skills) → `list_skills_by_app`.
 */
const PROC_PREPOSITIONS = new Set([
	"by",
	"for",
	"to",
	"from",
	"with",
	"of",
	"in",
	"as",
]);

/**
 * Decorate a proc with the router as its object, inserting it after the verb:
 * `{verb}_{router}_{rest}` (rest may be empty → `{verb}_{router}`). Used both
 * for the preposition case and for deterministic collision disambiguation.
 */
function decorateWithRouter(proc: string, router: string): string {
	const words = proc.split("_").filter(Boolean);
	const [verb, ...rest] = words;
	if (!verb) return router;
	return [verb, router, ...rest].filter(Boolean).join("_");
}

/**
 * Verb-first MCP tool id from an oRPC endpoint, following the
 * "MCP Tool Naming Convention" in CLAUDE.md (`verb_object` /
 * `verb_object_qualifier`). Router-name suffixes are NOT appended — the router
 * is the Code Mode namespace, so `skills.list_by_app_skills` becomes
 * `skills.list_skills_by_app`.
 */
export function generatedToolIdForEndpoint(
	endpoint: ResolvedContractEndpoint,
): string {
	if (endpoint.route?.operationId) return snakeCase(endpoint.route.operationId);

	const proc = snakeCase(endpoint.procPath.replace(/\//g, "_"));
	const router = snakeCase(endpoint.router);
	if (!proc) return router;

	// Proc already contains the router token sequence anywhere (e.g. proc
	// `search_memory_graph` for router `memory_graph`, or proc ending in
	// `_skills` for router `skills`) → leave it untouched.
	const procWords = proc.split("_").filter(Boolean);
	const routerWords = router.split("_").filter(Boolean);
	if (containsTokenSequence(procWords, routerWords)) return proc;

	const [verb, ...rest] = procWords;
	if (!verb) return router;

	// Bare verb (`get`, `list`, `search`, `create`) → `{verb}_{router}`.
	if (rest.length === 0) return `${verb}_${router}`;

	// Preposition phrase (`list_by_app`) → insert router after the verb.
	if (PROC_PREPOSITIONS.has(rest[0]!)) return decorateWithRouter(proc, router);

	// Proc already names a real object (`rotate_access_key`, `run_workflow`)
	// → return it without router decoration.
	return proc;
}

/** True when `needle` appears as a contiguous subsequence of `haystack`. */
function containsTokenSequence(haystack: string[], needle: string[]): boolean {
	if (needle.length === 0) return false;
	for (let i = 0; i + needle.length <= haystack.length; i++) {
		let match = true;
		for (let j = 0; j < needle.length; j++) {
			if (haystack[i + j] !== needle[j]) {
				match = false;
				break;
			}
		}
		if (match) return true;
	}
	return false;
}

/**
 * Generate tool ids for a set of endpoints with deterministic collision
 * resolution: when two endpoints would produce the same tool id, ALL colliding
 * entries are disambiguated by slotting the router after the verb
 * (`{verb}_{router}_{rest}`). Per-endpoint overrides win and are never
 * collision-adjusted.
 */
export function generateToolIdMap(
	endpoints: ResolvedContractEndpoint[],
	overrides?: Record<string, string>,
): Map<string, string> {
	const byEndpoint = new Map<string, string>();
	const counts = new Map<string, ResolvedContractEndpoint[]>();

	for (const endpoint of endpoints) {
		const endpointPath = `${endpoint.router}/${endpoint.procPath}`;
		const override = overrides?.[endpointPath];
		const generated = override ?? generatedToolIdForEndpoint(endpoint);
		byEndpoint.set(endpointPath, generated);
		if (override) continue;
		const bucket = counts.get(generated) ?? [];
		bucket.push(endpoint);
		counts.set(generated, bucket);
	}

	for (const [toolId, colliding] of counts) {
		if (colliding.length < 2) continue;
		console.warn(
			`[tool-schema-sync] tool id collision on "${toolId}" across ${colliding
				.map((endpoint) => `${endpoint.router}/${endpoint.procPath}`)
				.join(", ")} — disambiguating with router prefix.`,
		);
		for (const endpoint of colliding) {
			const endpointPath = `${endpoint.router}/${endpoint.procPath}`;
			const proc = snakeCase(endpoint.procPath.replace(/\//g, "_"));
			const router = snakeCase(endpoint.router);
			byEndpoint.set(endpointPath, decorateWithRouter(proc, router));
		}
	}

	// Write-time config lint: any tool id still claimed by 2+ endpoints after
	// overrides + router disambiguation violates the (app_id, tool_id) unique
	// index — and worse, `upsertTool` matches by (appId, toolId), so the second
	// projection would silently clobber the first row instead of failing.
	// Reject the whole sync before any write, naming the colliders. Overrides
	// are never collision-adjusted, so this fires for override↔override and
	// override↔generated collisions plus unresolvable generated residue.
	const endpointsByFinalToolId = new Map<string, string[]>();
	for (const [endpointPath, toolId] of byEndpoint) {
		const bucket = endpointsByFinalToolId.get(toolId) ?? [];
		bucket.push(endpointPath);
		endpointsByFinalToolId.set(toolId, bucket);
	}
	const residualCollisions = [...endpointsByFinalToolId].filter(
		([, endpointPaths]) => endpointPaths.length > 1,
	);
	if (residualCollisions.length > 0) {
		throw new Error(
			`TOOL_ID_COLLISION: ${residualCollisions
				.map(
					([toolId, endpointPaths]) =>
						`"${toolId}" is claimed by ${endpointPaths.join(", ")}`,
				)
				.join(
					"; ",
				)}. Each endpoint in one app must map to a unique tool_id (idx_app_tool_unique) — set distinct toolIdOverrides for the colliding endpoints.`,
		);
	}

	return byEndpoint;
}

import { baseErrorConstructors } from "@tedix/api-contract/errors";

export const CODE_MODE_TOOL_NAME = "code";
export const CALLABLE_RE = /^[A-Za-z_]\w*\.[A-Za-z_]\w*$/;

const MAX_DISCOVERY_QUERY_LENGTH = 240;
const MAX_DISCOVERY_RESULTS = 12;
// Wide enough for create_work_items, whose projectId is its 16th property.
const MAX_DISCOVERY_PROPERTIES = 32;
const MAX_DISCOVERY_DESCRIPTION_LENGTH = 160;

/**
 * Prefer the deterministic route capability; user text is only a fallback.
 * Quoted text and UUIDs in that text are argument values, not intent; a
 * quoted Work title and a project id pushed create_work_items out of the
 * planner's cut.
 */
export function writeDiscoveryQuery(args: {
	capability: string | null;
	content: string;
}): string {
	const source =
		args.capability?.trim() ||
		args.content
			.replace(/"[^"]*"|“[^”]*”/g, " ")
			.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, " ")
			.trim();
	return source
		.replace(/[._/-]+/g, " ")
		.replace(/\s+/g, " ")
		.slice(0, MAX_DISCOVERY_QUERY_LENGTH);
}

export function codeModeDiscoveryParams(
	query: string,
): Record<string, unknown> {
	// Over-fetch: reads and skills are dropped before the planner's cut, so they
	// cannot crowd the matching write out of it.
	const input = {
		query,
		includeParameters: true,
		detail: "full",
		limit: MAX_DISCOVERY_RESULTS * 4,
	};
	return {
		name: CODE_MODE_TOOL_NAME,
		arguments: {
			// Return only the catalog fields consumed by the planner. Raw JSON Schema
			// for dozens of tools exceeds Code Mode's model-output budget and becomes
			// a deliberately truncated (therefore unparseable) string.
			code: `async () => { const page = await discover.search(${JSON.stringify(input)}); return page.results.filter((hit) => hit.callable && hit.annotations?.readOnlyHint !== true).slice(0, ${MAX_DISCOVERY_RESULTS}).map((hit) => ({ callable: hit.callable, description: String(hit.description || "").slice(0, ${MAX_DISCOVERY_DESCRIPTION_LENGTH}), annotations: hit.annotations, _meta: hit._meta, parameters: hit.parameters ? { properties: Object.fromEntries(Object.entries(hit.parameters.properties || {}).slice(0, ${MAX_DISCOVERY_PROPERTIES}).map(([name, schema]) => [name, { type: schema && typeof schema === "object" && "type" in schema ? schema.type : "any" }])), required: Array.isArray(hit.parameters.required) ? hit.parameters.required.slice(0, ${MAX_DISCOVERY_PROPERTIES}) : [] } : undefined })); }`,
		},
	};
}

/** Fetch one complete input contract after selection, without its output schema. */
export function codeModeDescribeParams(
	callable: string,
): Record<string, unknown> {
	if (!CALLABLE_RE.test(callable))
		throw baseErrorConstructors.BAD_REQUEST({
			message: `Invalid Code Mode callable: ${callable}`,
		});
	return {
		name: CODE_MODE_TOOL_NAME,
		arguments: {
			code: `async () => { const hit = await discover.describe({ callable: ${JSON.stringify(callable)} }); return hit ? [{ callable: hit.callable, description: hit.description, annotations: hit.annotations, _meta: hit._meta, parameters: hit.parameters }] : []; }`,
		},
	};
}

/**
 * Fetch one known write primitive's complete input contract in a single Code
 * Mode call, skipping the catalog search. A bare tool name (no namespace) is
 * resolved to the first callable ending in `.<name>`, because the namespace
 * that projects it differs per aggregate (`kernel.` vs `home.`).
 */
export function codeModeCanonicalDescribeParams(
	name: string,
): Record<string, unknown> {
	if (!CALLABLE_RE.test(name) && !/^[A-Za-z_]\w*$/.test(name))
		throw baseErrorConstructors.BAD_REQUEST({
			message: `Invalid Code Mode tool name: ${name}`,
		});
	// A literal describe lets the gateway load only this namespace. Wrapping it
	// in a variable/projection forces full aggregate discovery at cold ingress.
	if (name.includes("."))
		return {
			name: CODE_MODE_TOOL_NAME,
			arguments: {
				code: `async () => await discover.describe({"callable":${JSON.stringify(name)}})`,
			},
		};
	const resolve = `page.results.find((hit) => typeof hit.callable === "string" && hit.callable.endsWith(${JSON.stringify(`.${name}`)}))?.callable ?? null`;
	const search = `const page = await discover.search(${JSON.stringify({ query: name, limit: 5 })}); `;
	return {
		name: CODE_MODE_TOOL_NAME,
		arguments: {
			code: `async () => { ${search}const callable = ${resolve}; if (!callable) return []; const hit = await discover.describe({ callable }); return hit ? [{ callable: hit.callable, description: hit.description, annotations: hit.annotations, _meta: hit._meta, parameters: hit.parameters }] : []; }`,
		},
	};
}

/**
 * Find every catalog entry whose tool is `toolName`, with its wire binding, in
 * one Code Mode call. A programmatic caller's `tools/list` on a Code Mode
 * gateway is the compact surface (`code`, `ask`, ...), so a stored native tool
 * can only be re-validated through the gateway's own catalog: search by the
 * bare tool name, or the persisted RPC endpoint after a rename, with metadata.
 * Replay needs no input or output schemas;
 * describing hits hydrates those definitions concurrently in the gateway.
 */
export function codeModeReplayLookupParams(
	toolName: string,
	rpcEndpoint?: string,
): Record<string, unknown> {
	if (!/^[A-Za-z_][\w-]*$/.test(toolName))
		throw baseErrorConstructors.BAD_REQUEST({
			message: `Invalid Code Mode tool name: ${toolName}`,
		});
	const projectedName = toolName.replace(/-/g, "_");
	const query = rpcEndpoint
		? rpcEndpoint.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/\//g, " ")
		: projectedName;
	const search = `const page = await discover.search(${JSON.stringify({ query, limit: 25, includeMetadata: true })}); `;
	const predicate = rpcEndpoint
		? `hit.wire?.endpoint === ${JSON.stringify(rpcEndpoint)}`
		: `hit.tool === ${JSON.stringify(projectedName)}`;
	const match = `const rowsOf = (page) => (page.results ?? []).filter((hit) => ${predicate} && typeof hit.callable === "string"); `;
	const hits = `let hits = rowsOf(page).slice(0, 8); `;
	// Unfiltered search shows a tool every tedi has (`open_computer`) as one
	// representative row and lists the other tedis in `equivalentTediOwners`.
	// A namespace-filtered search returns each owner's own row and wire name.
	const owners = rpcEndpoint
		? ""
		: `const seen = new Set(hits.map((hit) => hit.callable)); const owners = hits.flatMap((hit) => Array.isArray(hit.equivalentTediOwners) ? hit.equivalentTediOwners : []).filter((owner) => owner && typeof owner.namespace === "string" && typeof owner.callable === "string" && !seen.has(owner.callable) && seen.add(owner.callable)).slice(0, 16); const owned = await Promise.all(owners.map((owner) => discover.search({ ...${JSON.stringify({ query, limit: 5, includeMetadata: true })}, namespace: owner.namespace }).then(rowsOf, () => []))); hits = [...hits, ...owned.flat().filter((hit) => !hits.some((prior) => prior.callable === hit.callable))]; `;
	return {
		name: CODE_MODE_TOOL_NAME,
		arguments: {
			code: `async () => { ${search}${match}${hits}${owners}return hits.map((hit) => ({ callable: hit.callable, annotations: hit.annotations, _meta: hit._meta, native: hit.native, wire: hit.wire })); }`,
		},
	};
}

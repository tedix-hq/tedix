import { baseErrorConstructors } from "@tedix/api-contract/errors";
/**
 * Code Mode transport helpers for Home's approved-write path.
 *
 * Aggregate MCP apps intentionally expose `code`, not thousands of raw tools.
 * Approval planning may use `discover.search` to obtain a bounded, schema-rich
 * catalog, but execution is still a single server-built call using only the
 * callable and arguments persisted in the approval payload.
 */

import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import {
	stripCodeModeExecutionEnvelope,
	unwrapCallToolResult,
} from "@tedix/mcp-shared/tool-result";
import { McpNativeDescriptorSchema } from "@tedix/api-contract/schemas/mcp-native-transport";

export const CODE_MODE_TOOL_NAME = "code";

export type KernelWriteTransport = "direct" | "codemode";

export interface CodeModeCatalogTool {
	name: string;
	authorized?: boolean;
	_meta?: Record<string, unknown>;
	description?: string;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
	inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
	native?: { name: string };
	/**
	 * The gateway's own wire binding for the callable, whenever the catalog
	 * reports one: the native tool name on that gateway and its endpoint. Set
	 * regardless of native-transport eligibility, so an approved call stored by
	 * its wire name can be matched to its live catalog entry.
	 */
	wire?: { name: string; endpoint: string | null };
}

interface CodeModeDiscoveryEntry {
	callable?: unknown;
	authorized?: unknown;
	_meta?: unknown;
	description?: unknown;
	annotations?: unknown;
	parameters?: unknown;
	native?: unknown;
	wire?: unknown;
}

type ToolCallResult = {
	structuredContent?: unknown;
	content?: unknown;
	isError?: boolean;
};

const CALLABLE_RE = /^[A-Za-z_]\w*\.[A-Za-z_]\w*$/;
const MAX_DISCOVERY_QUERY_LENGTH = 240;
const MAX_DISCOVERY_RESULTS = 12;
// Wide enough for create_work_items, whose projectId is its 16th property.
const MAX_DISCOVERY_PROPERTIES = 32;
const MAX_DISCOVERY_DESCRIPTION_LENGTH = 160;

function recordFrom(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function parseJson(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

export function isCodeModeCatalog(tools: Array<{ name: string }>): boolean {
	return tools.some((tool) => tool.name === CODE_MODE_TOOL_NAME);
}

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
			code: `async () => { const page = await discover.search(${JSON.stringify(input)}); const hits = Array.isArray(page) ? page : page.results; return hits.filter((hit) => hit.callable && hit.annotations?.readOnlyHint !== true).slice(0, ${MAX_DISCOVERY_RESULTS}).map((hit) => ({ callable: hit.callable, description: String(hit.description || "").slice(0, ${MAX_DISCOVERY_DESCRIPTION_LENGTH}), annotations: hit.annotations, _meta: hit._meta, parameters: hit.parameters ? { properties: Object.fromEntries(Object.entries(hit.parameters.properties || {}).slice(0, ${MAX_DISCOVERY_PROPERTIES}).map(([name, schema]) => [name, { type: schema && typeof schema === "object" && "type" in schema ? schema.type : "any" }])), required: Array.isArray(hit.parameters.required) ? hit.parameters.required.slice(0, ${MAX_DISCOVERY_PROPERTIES}) : [] } : undefined })); }`,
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
	const resolve = `(() => { const hits = Array.isArray(page) ? page : page.results; return hits.find((hit) => typeof hit.callable === "string" && hit.callable.endsWith(${JSON.stringify(`.${name}`)}))?.callable ?? null; })()`;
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
	const match = `const rowsOf = (page) => (Array.isArray(page) ? page : page.results ?? []).filter((hit) => ${predicate} && typeof hit.callable === "string"); `;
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

/** Code Mode keeps an over-budget result and returns a handle to page it. */
export function codeModeResultHandle(result: unknown): string | null {
	let parsed: unknown;
	try {
		parsed = parseJson(
			stripCodeModeExecutionEnvelope(
				unwrapCallToolResult(result, CODE_MODE_TOOL_NAME),
			),
		);
	} catch {
		return null;
	}
	const record = recordFrom(parsed);
	return record?.__tedix_result_handle === true &&
		typeof record.handle === "string" &&
		/^[\w-]{1,128}$/.test(record.handle)
		? record.handle
		: null;
}

/** Characters per page: one page stays under the model-facing result budget. */
const RESULT_PAGE_CHARS = 16_000;

/** Read one page of a kept result (see {@link codeModeResultHandle}). */
export function codeModeReadResultParams(
	handle: string,
	offset: number,
): Record<string, unknown> {
	return {
		name: CODE_MODE_TOOL_NAME,
		arguments: {
			code: `async () => await discover.read_result(${codeModeLiteral({ handle, offset, limit: RESULT_PAGE_CHARS })})`,
		},
	};
}

/**
 * Reassemble a kept result from its pages: `{ value, complete }` when it fits
 * one page, else `{ text, nextOffset }` slices of its compact JSON.
 */
export async function readCodeModeResultPages(
	handle: string,
	readPage: (params: Record<string, unknown>) => Promise<unknown>,
	maxPages = 8,
): Promise<unknown> {
	let text = "";
	let offset = 0;
	for (let page = 0; page < maxPages; page++) {
		const data = recordFrom(
			codeModeResultData(
				(await readPage(
					codeModeReadResultParams(handle, offset),
				)) as ToolCallResult,
			),
		);
		if (!data) return null;
		if (data.complete === true && "value" in data) return data.value;
		if (typeof data.text !== "string") return null;
		text += data.text;
		if (typeof data.nextOffset !== "number") return parseJson(text);
		offset = data.nextOffset;
	}
	return null;
}

/** Parse the outer `code` tool result into the same shape as raw tools/list. */
export function parseCodeModeCatalog(result: unknown): CodeModeCatalogTool[] {
	let parsed: unknown;
	try {
		parsed = parseJson(
			stripCodeModeExecutionEnvelope(
				unwrapCallToolResult(result, CODE_MODE_TOOL_NAME),
			),
		);
	} catch {
		return [];
	}
	return parseCodeModeCatalogValue(parsed);
}

/**
 * Describe results, reassembling an entry Code Mode kept behind a result
 * handle. One tool's full schema can exceed the model-facing result budget
 * (`create_os_output` described at 27,691 characters on 2026-12-09, against
 * about 12,000), and the handle envelope alone has no callable.
 */
export async function parseDescribedCatalog(
	result: unknown,
	readPage: (params: Record<string, unknown>) => Promise<unknown>,
): Promise<CodeModeCatalogTool[]> {
	const tools = parseCodeModeCatalog(result);
	if (tools.length > 0) return tools;
	const handle = codeModeResultHandle(result);
	return handle
		? parseCodeModeCatalogValue(await readCodeModeResultPages(handle, readPage))
		: tools;
}

/** Catalog entries from an already-parsed Code Mode value. */
export function parseCodeModeCatalogValue(
	parsed: unknown,
): CodeModeCatalogTool[] {
	const entries = Array.isArray(parsed)
		? parsed
		: Array.isArray(recordFrom(parsed)?.results)
			? (recordFrom(parsed)?.results as unknown[])
			: typeof recordFrom(parsed)?.callable === "string"
				? [parsed]
				: [];
	return entries.flatMap((value) => {
		const entry = recordFrom(value) as CodeModeDiscoveryEntry | null;
		if (!entry || typeof entry.callable !== "string") return [];
		if (!CALLABLE_RE.test(entry.callable)) return [];
		const annotations = recordFrom(entry.annotations);
		const metadata = recordFrom(entry._meta);
		const parameters = recordFrom(entry.parameters);
		const native = McpNativeDescriptorSchema.safeParse(entry.native);
		const wire = recordFrom(entry.wire);
		return [
			{
				name: entry.callable,
				...(typeof entry.authorized === "boolean"
					? { authorized: entry.authorized }
					: {}),
				...(metadata ? { _meta: metadata } : {}),
				...(typeof entry.description === "string"
					? { description: entry.description }
					: {}),
				...(annotations
					? {
							annotations: {
								...(typeof annotations.readOnlyHint === "boolean"
									? { readOnlyHint: annotations.readOnlyHint }
									: {}),
								...(typeof annotations.destructiveHint === "boolean"
									? { destructiveHint: annotations.destructiveHint }
									: {}),
							},
						}
					: {}),
				...(parameters ? { inputSchema: parameters } : {}),
				...(native.success && native.data.eligible && native.data.authorized
					? { native: { name: native.data.name } }
					: {}),
				...(native.success
					? {
							wire: {
								name: native.data.name,
								endpoint: native.data.endpoint || null,
							},
						}
					: typeof wire?.name === "string" && wire.name.length > 0
						? {
								wire: {
									name: wire.name,
									endpoint:
										typeof wire.endpoint === "string" ? wire.endpoint : null,
								},
							}
						: {}),
			},
		];
	});
}

/** Build the only Code Mode source allowed to cross the approval boundary. */
export function codeModeExecutionParams(
	callable: string,
	args: Record<string, unknown>,
): Record<string, unknown> {
	if (!CALLABLE_RE.test(callable)) {
		throw baseErrorConstructors.BAD_REQUEST({
			message: `Invalid Code Mode callable: ${callable}`,
		});
	}
	return {
		name: CODE_MODE_TOOL_NAME,
		arguments: {
			code: `async () => await ${callable}(${JSON.stringify(args)})`,
		},
	};
}

/** Unwrap the result of the outer `code` tool for transcript/evidence storage. */
export function codeModeResultData(result: ToolCallResult): unknown {
	const normalized = stripCodeModeExecutionEnvelope(
		unwrapCallToolResult(result, CODE_MODE_TOOL_NAME),
	);
	if (typeof normalized !== "string") return normalized;
	try {
		return JSON.parse(normalized);
	} catch {
		return normalized;
	}
}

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

import { CALLABLE_RE, CODE_MODE_TOOL_NAME } from "./write-codemode-discovery";

export {
	CODE_MODE_TOOL_NAME,
	codeModeCanonicalDescribeParams,
	codeModeDescribeParams,
	codeModeDiscoveryParams,
	codeModeReplayLookupParams,
	writeDiscoveryQuery,
} from "./write-codemode-discovery";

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
	wire?: { name: string; endpoint: string | null; dispatchHash?: string };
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
									...(typeof wire.dispatchHash === "string"
										? { dispatchHash: wire.dispatchHash }
										: {}),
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

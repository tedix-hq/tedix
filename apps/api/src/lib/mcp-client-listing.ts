/**
 * MCP catalog listing: bounded, cursor-paginated reads of a connected server's
 * tools, resources, prompts and skills, plus the drift-check tool listing.
 */

import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type BoundedMcpList,
	collectBoundedMcpList,
} from "@tedix/mcp-shared/bounded-list";
import {
	AuthRequiredError,
	createMcpSession,
	defaultFetch,
	errorMessage,
	type FetchFn,
	type McpSession,
	RESULT_OBJECT,
} from "./mcp-client-connect";

// =============================================================================
// Types
// =============================================================================

/**
 * Icon object per MCP 2025-11-25 spec.
 * Applies to tools, resources, and prompts.
 */
interface McpIcon {
	src: string;
	mimeType?: string;
	sizes?: string[];
	theme?: "light" | "dark";
}

interface McpToolSchema {
	name: string;
	title?: string;
	description?: string;
	inputSchema?: {
		type: string;
		properties?: Record<string, unknown>;
		required?: string[];
	};
	outputSchema?: Record<string, unknown>;
	icons?: McpIcon[];
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		openWorldHint?: boolean;
		idempotentHint?: boolean;
	};
	execution?: {
		taskSupport?: "forbidden" | "optional" | "required";
	};
	_meta?: Record<string, unknown>;
}

interface McpResourceSchema {
	name?: string;
	title?: string;
	uri: string;
	description?: string;
	mimeType?: string;
	icons?: McpIcon[];
	annotations?: {
		audience?: string[];
		priority?: number;
	};
	_meta?: Record<string, unknown>;
}

interface McpResourceTemplateSchema {
	name: string;
	title?: string;
	uriTemplate: string;
	description?: string;
	mimeType?: string;
	icons?: McpIcon[];
	annotations?: {
		audience?: string[];
		priority?: number;
	};
	_meta?: Record<string, unknown>;
}

interface McpPromptSchema {
	name: string;
	description?: string;
	arguments?: Array<{
		name: string;
		description?: string;
		required?: boolean;
	}>;
}

/** SEP-2640 skills/list entry. Resource bytes are intentionally not fetched during scans. */
export interface McpSkillManifest {
	uri: string;
	frontmatter: Record<string, unknown>;
	resources: Array<{ uri: string; digest: string; size: number }> | "dynamic";
}

export interface McpServerCapabilities {
	extensions?: Record<string, unknown>;
	experimental?: Record<string, unknown>;
	logging?: Record<string, unknown>;
	prompts?: { listChanged?: boolean };
	resources?: { subscribe?: boolean; listChanged?: boolean };
	tools?: { listChanged?: boolean };
}

export interface McpServerInfo {
	name: string;
	version?: string;
	protocolVersion?: string;
	capabilities?: McpServerCapabilities;
	instructions?: string;
	tools: McpToolSchema[];
	resources: McpResourceSchema[];
	resourceTemplates: McpResourceTemplateSchema[];
	prompts: McpPromptSchema[];
	skills: McpSkillManifest[];
	/**
	 * Per-list truncation, carried beside the arrays because absence of evidence
	 * is not evidence of absence: a consumer that treats a cut-short array as the
	 * server's complete catalog concludes a tool, resource, or prompt does not
	 * exist when it is merely past the pagination bound. A list that failed
	 * outright is reported truncated too — its error is in {@link methodErrors}
	 * and its emptiness proves nothing.
	 */
	listsTruncated: {
		tools: boolean;
		resources: boolean;
		resourceTemplates: boolean;
		prompts: boolean;
		skills: boolean;
	};
	methodErrors?: Record<string, string>;
	partialAuth?: boolean;
}

function parseMcpSkillManifest(value: unknown): McpSkillManifest {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Invalid skills/list entry: expected an object");
	}
	const entry = value as Record<string, unknown>;
	if (typeof entry.uri !== "string" || entry.uri.length === 0) {
		throw new Error("Invalid skills/list entry: uri is required");
	}
	if (
		!entry.frontmatter ||
		typeof entry.frontmatter !== "object" ||
		Array.isArray(entry.frontmatter)
	) {
		throw new Error("Invalid skills/list entry: frontmatter must be an object");
	}
	const frontmatter = entry.frontmatter as Record<string, unknown>;
	if (
		typeof frontmatter.name !== "string" ||
		typeof frontmatter.description !== "string"
	) {
		throw new Error(
			"Invalid skills/list entry: frontmatter name and description are required",
		);
	}
	if (entry.resources === "dynamic")
		return { uri: entry.uri, frontmatter, resources: "dynamic" };
	if (!Array.isArray(entry.resources)) {
		throw new Error(
			'Invalid skills/list entry: resources must be an array or "dynamic"',
		);
	}
	const resources = entry.resources.map((resource) => {
		if (!resource || typeof resource !== "object" || Array.isArray(resource)) {
			throw new Error("Invalid skills/list resource: expected an object");
		}
		const item = resource as Record<string, unknown>;
		if (
			typeof item.uri !== "string" ||
			typeof item.digest !== "string" ||
			!/^sha256:[0-9a-f]{64}$/.test(item.digest) ||
			!Number.isSafeInteger(item.size) ||
			(item.size as number) < 0
		) {
			throw new Error(
				"Invalid skills/list resource: expected uri, sha256 digest, and non-negative byte size",
			);
		}
		return { uri: item.uri, digest: item.digest, size: item.size as number };
	});
	return { uri: entry.uri, frontmatter, resources };
}

/**
 * Walk one list method page by page under the shared bounds. Each page is a
 * `client.request` with an explicit cursor rather than the SDK's aggregating
 * `listTools()`: that path throws away every entry when its page cap is hit
 * (a cut-short catalog must be kept and marked truncated), gates on the
 * advertised capability, and re-projects entries through the spec schema,
 * dropping vendor fields a scan records. `skills/list` (SEP-2640) has no SDK
 * method at all.
 */
function listMethod<T>(
	session: McpSession,
	method: string,
	field: string,
	timeout: number,
	parse: (value: unknown) => T = (value) => value as T,
	requireItems = false,
): Promise<BoundedMcpList<T>> {
	return collectBoundedMcpList<T>(async (cursor) => {
		const result = await session.run(() =>
			session.client.request(
				{ method, params: cursor === undefined ? {} : { cursor } },
				RESULT_OBJECT,
				{ timeout },
			),
		);
		const items = result[field];
		if (requireItems && !Array.isArray(items)) {
			throw new Error(`Invalid ${method} result: expected a ${field} array`);
		}
		return {
			items: Array.isArray(items) ? items.map(parse) : undefined,
			nextCursor: result.nextCursor,
		};
	});
}

function parseDriftTool(value: unknown) {
	if (!isRecord(value) || typeof value.name !== "string" || !value.name) {
		throw new Error("Invalid tools/list entry: expected a tool name");
	}
	const { name, description } = value;
	if (description !== undefined && typeof description !== "string") {
		throw new Error("Invalid tools/list entry: expected a string description");
	}
	return { ...value, name, description };
}

/** Read the complete tool catalog in one session before drift can remove tools. */
export async function listMcpToolsForDrift(
	endpoint: string,
	fetchFn: FetchFn = defaultFetch,
) {
	const timeout = 15_000;
	const deadline = AbortSignal.timeout(timeout);
	const session = await createMcpSession(endpoint, {
		fetchFn: (url, init) =>
			fetchFn(url, {
				...init,
				signal: init?.signal
					? AbortSignal.any([init.signal, deadline])
					: deadline,
			}),
	});

	try {
		await session.connect({ timeout });
		const { items, truncated } = await listMethod(
			session,
			"tools/list",
			"tools",
			timeout,
			parseDriftTool,
			true,
		);
		if (truncated) throw new Error("Upstream tools/list was incomplete");
		return { kind: "listed", tools: items } as const;
	} catch (error) {
		if (error instanceof AuthRequiredError) {
			return { kind: "requires_auth" } as const;
		}
		if (error instanceof session.sdk.SdkHttpError) {
			return { kind: "http_error", status: error.status } as const;
		}
		if (error instanceof session.sdk.ProtocolError) {
			return { kind: "mcp_error" } as const;
		}
		throw error;
	} finally {
		await session.terminate();
		await session.close();
	}
}

async function settleMcpList<T>(
	fn: () => Promise<T>,
): Promise<PromiseSettledResult<T>> {
	try {
		return { status: "fulfilled", value: await fn() };
	} catch (reason) {
		return { status: "rejected", reason };
	}
}

/**
 * Read the connected server's identity and the catalogs it advertises, keeping
 * each list's truncation beside its entries.
 */
export async function readServerInfo(
	session: McpSession,
	timeout: number,
): Promise<McpServerInfo> {
	const { client } = session;
	const serverVersion = client.getServerVersion();
	const capabilities = client.getServerCapabilities() as
		| McpServerCapabilities
		| undefined;

	const complete = <T>(): PromiseSettledResult<BoundedMcpList<T>> => ({
		status: "fulfilled",
		value: { items: [], truncated: false },
	});
	const toolsResult = await settleMcpList(() =>
		listMethod<McpToolSchema>(
			session,
			"tools/list",
			"tools",
			timeout,
			(value) => {
				const tool = value as McpToolSchema;
				// Preserve the Apps SDK's top-level declaration in the same catalog
				// metadata field as its compatibility mirror.
				if (!isRecord(value) || !Array.isArray(value.securitySchemes))
					return tool;
				return {
					...tool,
					_meta: { ...tool._meta, securitySchemes: value.securitySchemes },
				};
			},
		),
	);
	const resourcesResult = capabilities?.resources
		? await settleMcpList(() =>
				listMethod<McpResourceSchema>(
					session,
					"resources/list",
					"resources",
					timeout,
				),
			)
		: complete<McpResourceSchema>();
	const resourceTemplatesResult = capabilities?.resources
		? await settleMcpList(() =>
				listMethod<McpResourceTemplateSchema>(
					session,
					"resources/templates/list",
					"resourceTemplates",
					timeout,
				),
			)
		: complete<McpResourceTemplateSchema>();
	const promptsResult = capabilities?.prompts
		? await settleMcpList(() =>
				listMethod<McpPromptSchema>(
					session,
					"prompts/list",
					"prompts",
					timeout,
				),
			)
		: complete<McpPromptSchema>();
	const skillsAdvertised = Object.hasOwn(
		capabilities?.extensions ?? {},
		"io.modelcontextprotocol/skills",
	);
	const skillsResult = skillsAdvertised
		? await settleMcpList(() =>
				listMethod(
					session,
					"skills/list",
					"skills",
					timeout,
					parseMcpSkillManifest,
				),
			)
		: complete<McpSkillManifest>();

	// A rejected list yields no entries AND no knowledge, so it is truncated:
	// the empty array must never be read as "the server has none".
	const entries = <T>(result: PromiseSettledResult<BoundedMcpList<T>>): T[] =>
		result.status === "fulfilled" ? result.value.items : [];
	const truncated = (
		result: PromiseSettledResult<BoundedMcpList<unknown>>,
	): boolean => result.status !== "fulfilled" || result.value.truncated;

	const allResults = [
		toolsResult,
		resourcesResult,
		resourceTemplatesResult,
		promptsResult,
		skillsResult,
	];
	const authErrors = allResults.filter(
		(r) => r.status === "rejected" && r.reason instanceof AuthRequiredError,
	);

	const methodErrors: Record<string, string> = {};
	const failure = (result: PromiseSettledResult<unknown>) =>
		result.status === "rejected"
			? errorMessage(session.sdk, result.reason)
			: undefined;
	for (const [name, result] of [
		["tools", toolsResult],
		["resources", resourcesResult],
		["resourceTemplates", resourceTemplatesResult],
		["prompts", promptsResult],
		["skills", skillsResult],
	] as const) {
		const message = failure(result);
		if (message !== undefined) methodErrors[name] = message;
	}

	return {
		name: serverVersion?.name ?? "unknown",
		version: serverVersion?.version,
		protocolVersion: client.getNegotiatedProtocolVersion(),
		capabilities,
		instructions: client.getInstructions(),
		tools: entries(toolsResult),
		resources: entries(resourcesResult),
		resourceTemplates: entries(resourceTemplatesResult),
		prompts: entries(promptsResult),
		skills: entries(skillsResult),
		listsTruncated: {
			tools: truncated(toolsResult),
			resources: truncated(resourcesResult),
			resourceTemplates: truncated(resourceTemplatesResult),
			prompts: truncated(promptsResult),
			skills: truncated(skillsResult),
		},
		methodErrors:
			Object.keys(methodErrors).length > 0 ? methodErrors : undefined,
		partialAuth: authErrors.length > 0 && authErrors.length < allResults.length,
	};
}

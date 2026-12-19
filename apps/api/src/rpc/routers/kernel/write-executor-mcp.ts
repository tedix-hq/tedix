/**
 * NOTE: the MCP call helpers (mcpHost/mcpCall and the credential-missing
 * sniff) are frozen copies of the ones in write-proposal.ts; both send through
 * the shared SDK v2 client in `lib/first-party-mcp.ts`. They were forked from the kernel's direct-read layer
 * (`execute.ts`), which was deleted — there is no read classifier
 * left to consult, so do not "reunify" these against a module that is gone.
 */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	type BoundedMcpList,
	collectBoundedMcpList,
} from "@tedix/mcp-shared/bounded-list";
import { CREDENTIAL_MISSING_META_KEY } from "@tedix/mcp-shared/tool-result";
import {
	FirstPartyMcpError,
	requestFirstPartyMcp,
} from "../../../lib/first-party-mcp";
import type { WriteExecutorEnv } from "./write-executor";

export interface McpTool {
	name: string;
	inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
	_meta?: Record<string, unknown>;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export type ToolCallResult = {
	_meta?: Record<string, unknown>;
	structuredContent?: unknown;
	content?: unknown;
	isError?: boolean;
};

export function mcpHost(mcpUrl: string, slug: string): string {
	// MCP_URL = https://mcp.tedix.dev -> {slug}.mcp.tedix.dev
	const host = new URL(mcpUrl).hostname;
	return `${slug}.${host}`;
}

export async function mcpCall(
	env: WriteExecutorEnv,
	host: string,
	organizationId: string,
	method: string,
	params: Record<string, unknown>,
	actingUserId?: string,
	approvedWorkResponderUserId?: string,
	approvedFactoryRequestId?: string,
	approvedHomeUserId?: string,
	verifiedConnectionExecute?: boolean,
	verifiedConnectionAdmin?: boolean,
	verifiedHumanBearerToken?: string,
): Promise<unknown | null> {
	if (!env.MCP_SERVICE || !env.MCP_URL) return null;
	const service = env.MCP_SERVICE;
	try {
		return await requestFirstPartyMcp(
			{
				url: `${env.MCP_URL}/mcp`,
				fetch: (url, init) => service.fetch(url, init),
				clientName: "tedix-home",
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": organizationId,
					"X-Tedix-Host": host,
					// Tenant control-plane audit marker → "kernel" actor in apps/mcp.
					"X-Tedix-Kernel": "true",
					...(verifiedConnectionExecute && verifiedHumanBearerToken
						? {
								"X-Forwarded-Authorization": `Bearer ${verifiedHumanBearerToken}`,
							}
						: {}),
					...(verifiedConnectionExecute
						? {
								"X-Tedix-Tedi-Scopes": verifiedConnectionAdmin
									? "connections.execute connections.admin"
									: "connections.execute",
							}
						: {}),
					...(approvedFactoryRequestId
						? { "X-Tedix-Approved-Factory-Request": approvedFactoryRequestId }
						: {}),
					...(actingUserId ? { "X-Tedix-Acting-User": actingUserId } : {}),
					...(approvedHomeUserId
						? { "X-Tedix-Approved-Home-User": approvedHomeUserId }
						: {}),
					...(approvedWorkResponderUserId
						? { "X-Tedix-Approved-Work-Responder": approvedWorkResponderUserId }
						: {}),
					...(env.PLATFORM_SERVICE_TOKEN
						? { Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}` }
						: {}),
				},
			},
			method,
			params,
		);
	} catch (error) {
		if (!(error instanceof FirstPartyMcpError)) throw error;
		if (error.kind === "http") {
			console.warn("[kernel.writeExec] mcp call not ok", {
				method,
				host,
				status: error.status,
			});
		} else {
			console.warn("[kernel.writeExec] mcp call error/parse", {
				method,
				host,
				error: JSON.stringify(error.rpcError ?? error.message).slice(0, 200),
			});
		}
		return null;
	}
}

type CatalogPage = {
	tools?: McpTool[];
	nextCursor?: unknown;
	_meta?: Record<string, unknown>;
};
type CatalogSnapshot = { version: string; catalog: BoundedMcpList<McpTool> };
// Bind snapshots to the service, organization and acting user. Every reuse
// requires a live version match; authorization is never taken from this cache.
const catalogs = new WeakMap<
	NonNullable<WriteExecutorEnv["MCP_SERVICE"]>,
	Map<string, CatalogSnapshot>
>();

export async function listUpstreamTools(
	env: WriteExecutorEnv,
	host: string,
	organizationId: string,
	actingUserId?: string,
): Promise<BoundedMcpList<McpTool>> {
	const service = env.MCP_SERVICE;
	if (!service || !env.MCP_URL)
		throw baseErrorConstructors.SERVICE_UNAVAILABLE({
			message: !service
				? "MCP service binding is not configured"
				: "MCP_URL is not configured",
		});
	let cache = catalogs.get(service);
	if (!cache) {
		cache = new Map();
		catalogs.set(service, cache);
	}
	const key = JSON.stringify([
		env.MCP_URL,
		host,
		organizationId,
		actingUserId ?? null,
	]);
	const prior = cache.get(key);
	const readPage = async (cursor?: string): Promise<CatalogPage> => {
		const page = (await mcpCall(
			env,
			host,
			organizationId,
			"tools/list",
			{
				...(cursor === undefined ? {} : { cursor }),
				...(cursor === undefined && prior
					? { _meta: { "com.tedix/catalogVersion": prior.version } }
					: {}),
			},
			actingUserId,
		)) as CatalogPage | null;
		if (!page)
			throw baseErrorConstructors.BAD_GATEWAY({
				message: "Provider tool catalog could not be listed (transport)",
			});
		return page;
	};
	const first = await readPage();
	const version = first._meta?.["com.tedix/catalogVersion"];
	if (
		prior &&
		version === prior.version &&
		first._meta?.["com.tedix/catalogUnchanged"] === true
	)
		return prior.catalog;
	cache.delete(key);

	const catalog = await collectBoundedMcpList<McpTool>(async (cursor) => {
		const page = cursor === undefined ? first : await readPage(cursor);
		if (
			version !== undefined &&
			page._meta?.["com.tedix/catalogVersion"] !== version
		)
			throw baseErrorConstructors.CONFLICT({
				message: "Provider tool catalog changed during pagination",
			});
		return { items: page.tools, nextCursor: page.nextCursor };
	});
	if (!catalog.truncated && typeof version === "string" && version.length > 0) {
		if (cache.size >= 200) cache.delete(cache.keys().next().value!);
		cache.set(key, { version, catalog });
	}
	return catalog;
}

/**
 * Whether the gateway stopped the call because no personal credential was on
 * file, so the provider was never called — drives the user-first → tenant
 * credential fallback. Provider error text never counts.
 */
export function isCredentialMissing(result: ToolCallResult | null): boolean {
	return (
		result?.isError === true &&
		result._meta?.[CREDENTIAL_MISSING_META_KEY] === true
	);
}

/** The text of an MCP content array, so chat shows words, not wire JSON. */
export function mcpContentText(content: unknown): string | null {
	if (!Array.isArray(content)) return null;
	const texts = content.flatMap((part) =>
		part &&
		typeof part === "object" &&
		(part as { type?: unknown }).type === "text" &&
		typeof (part as { text?: unknown }).text === "string"
			? [(part as { text: string }).text]
			: [],
	);
	return texts.length > 0 ? texts.join("\n") : null;
}

/** Bounded upstream-error text for the run/transcript record. */
export function boundedError(value: unknown): string {
	try {
		const text =
			typeof value === "string" ? value : JSON.stringify(value ?? null);
		return text.length > 300 ? `${text.slice(0, 300)}…` : text;
	} catch {
		return "[unserializable upstream error]";
	}
}

/**
 * The error a successful-looking tool result carries when the write did not
 * happen, or null. Code Mode returns an inner tool failure as a successful
 * `code` call whose value is `{ ok: false, error }`, and a provider can answer
 * HTTP 200 with `{ success: false }` or a bare `{ error }` body; recording any
 * of these as executed would report a false "Executed".
 */
export function reportedWriteFailure(data: unknown): unknown {
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const record = data as Record<string, unknown>;
	const error = record.error ?? record.message ?? data;
	if (
		record.ok === false ||
		record.success === false ||
		record.isError === true
	)
		return error;
	if (record.ok !== true && record.success !== true && record.error) {
		return record.error;
	}
	return null;
}

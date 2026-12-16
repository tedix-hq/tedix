import { canonicalPlatformCallable } from "@tedix/api-contract/utils/platform-namespaces";
import type { DbClient } from "@tedix/db/client";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import {
	FirstPartyMcpError,
	requestFirstPartyMcp,
} from "../../../lib/first-party-mcp";
import { fetchConversationHistory } from "./context-history";
import type { WriteProposalEnv } from "./write-proposal";
import type { McpTool, ToolParamDefaults } from "./write-tool-policy";

/**
 * The operator's previous messages in this Home conversation, oldest first,
 * for a Work create that refers back to them ("create both as described").
 * Bounded and fail-soft: no history means the request stands alone.
 */
export async function readEarlierRequests(
	db: DbClient,
	organizationId: string,
	conversationId: string | undefined,
	content: string,
): Promise<string[]> {
	if (!conversationId) return [];
	try {
		const { messages } = await fetchConversationHistory(
			db,
			organizationId,
			conversationId,
		);
		const strip = (text: string) =>
			text.replace(/\[\[tedix-context:[^\]]*\]\]/g, "").trim();
		const current = strip(content);
		return messages
			.filter((message) => message.role === "user")
			.map((message) => strip(message.content))
			.filter((text) => text.length > 0 && text !== current)
			.slice(-3)
			.map((text) => (text.length > 4000 ? `${text.slice(0, 4000)}…` : text));
	} catch {
		return [];
	}
}

export type CanonicalLookupOutcome =
	| "unavailable"
	| "not_found"
	| "unauthorized"
	| "authorization_unknown"
	| "timeout"
	| "lookup_failed"
	| "schema_missing"
	| "read_only";

export async function mcpCall(
	env: WriteProposalEnv,
	host: string,
	organizationId: string,
	method: string,
	params: Record<string, unknown>,
	actingUserId?: string,
	onFailure?: (outcome: CanonicalLookupOutcome) => void,
	lookupTimeoutMs?: number,
): Promise<unknown | null> {
	if (!env.MCP_SERVICE || !env.MCP_URL) {
		onFailure?.("unavailable");
		return null;
	}
	const service = env.MCP_SERVICE;
	try {
		return await requestFirstPartyMcp(
			{
				url: `${env.MCP_URL}/mcp`,
				fetch: (url, init) => service.fetch(url, init),
				clientName: "tedix-home",
				...(lookupTimeoutMs ? { timeoutMs: lookupTimeoutMs } : {}),
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": organizationId,
					"X-Tedix-Host": host,
					// Tenant control-plane audit marker → "kernel" actor in apps/mcp.
					"X-Tedix-Kernel": "true",
					...(actingUserId ? { "X-Tedix-Acting-User": actingUserId } : {}),
					...(env.PLATFORM_SERVICE_TOKEN
						? { Authorization: `Bearer ${env.PLATFORM_SERVICE_TOKEN}` }
						: {}),
				},
			},
			method,
			params,
		);
	} catch (error) {
		onFailure?.(
			error instanceof FirstPartyMcpError &&
				(error.status === 401 || error.status === 403)
				? "unauthorized"
				: (error instanceof FirstPartyMcpError && error.kind === "timeout") ||
					  (error instanceof Error &&
							(error.name === "TimeoutError" || error.name === "AbortError"))
					? "timeout"
					: "lookup_failed",
		);
		if (!(error instanceof FirstPartyMcpError)) throw error;
		if (error.kind === "http") {
			console.warn("[kernel.writeProposal] mcp call not ok", {
				method,
				host,
				status: error.status,
			});
		} else {
			console.warn("[kernel.writeProposal] mcp call error/parse", {
				method,
				failureKind:
					error.kind === "protocol" ? "protocol_error" : "unparseable",
			});
		}
		return null;
	}
}

/** Caps for operator-configured tool param defaults (defense in depth). */
const MAX_PARAM_DEFAULTS = 8;
const MAX_PARAM_DEFAULT_VALUE_LENGTH = 200;

function parseToolParamDefaults(metadata: unknown): ToolParamDefaults | null {
	if (!metadata || typeof metadata !== "object") return null;
	const mcpConfig = (metadata as { mcpConfig?: unknown }).mcpConfig;
	if (!mcpConfig || typeof mcpConfig !== "object") return null;
	const raw = (mcpConfig as { toolParamDefaults?: unknown }).toolParamDefaults;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const defaults: ToolParamDefaults = {};
	for (const [key, value] of Object.entries(raw)) {
		if (Object.keys(defaults).length >= MAX_PARAM_DEFAULTS) break;
		if (typeof value === "number" || typeof value === "boolean") {
			defaults[key] = value;
		} else if (
			typeof value === "string" &&
			value.length <= MAX_PARAM_DEFAULT_VALUE_LENGTH
		) {
			defaults[key] = value;
		}
	}
	return Object.keys(defaults).length > 0 ? defaults : null;
}

export function effectiveToolParamDefaults(
	toolName: string,
	providerSlug: string,
	configured: ToolParamDefaults | null,
): ToolParamDefaults | null {
	const callable = canonicalPlatformCallable(toolName);
	if (
		callable !== "organizations.install_tenant_mcp_app" &&
		callable !== "organizations.install_tenant_mcp_apps"
	) {
		return configured;
	}
	const enforced = {
		targetAggregatorSlug: providerSlug,
		dryRun: false,
	};
	return configured ? { ...configured, ...enforced } : enforced;
}

/**
 * Isolate-local cache of write catalogs and exact tool schemas. Listing and
 * describing cost one MCP round trip each on every write turn although they
 * change only when an app or its tools change. Keyed by acting user, because
 * tool visibility can depend on their connections. Empty results are never
 * cached; the executor validates the arguments again before anything runs.
 */
const WRITE_CATALOG_CACHE_TTL_MS = 5 * 60_000;
const WRITE_CATALOG_CACHE_MAX_ENTRIES = 256;
const writeCatalogCache = new Map<
	string,
	{ expiresAt: number; tools: McpTool[] }
>();

export async function cachedWriteCatalog(
	key: string,
	read: () => Promise<McpTool[]>,
): Promise<McpTool[]> {
	const now = Date.now();
	const hit = writeCatalogCache.get(key);
	if (hit && hit.expiresAt > now) return hit.tools;
	const tools = await read();
	if (tools.length > 0) {
		if (writeCatalogCache.size >= WRITE_CATALOG_CACHE_MAX_ENTRIES)
			writeCatalogCache.clear();
		writeCatalogCache.set(key, {
			expiresAt: now + WRITE_CATALOG_CACHE_TTL_MS,
			tools,
		});
	}
	return tools;
}

/** @internal Test seam: start every test with a cold catalog cache. */
export function clearWriteCatalogCacheForTests(): void {
	writeCatalogCache.clear();
}

/** Resolve the provider app (org `-tedix` variant preferred, bare fallback). */
export async function resolveProviderApp(
	db: DbClient,
	appSlug: string,
	organizationId: string,
	exact = false,
): Promise<{ slug: string; paramDefaults: ToolParamDefaults | null } | null> {
	const candidates = exact
		? [appSlug]
		: appSlug.endsWith("-tedix")
			? [appSlug, appSlug.replace(/-tedix$/, "")]
			: [`${appSlug}-tedix`, appSlug];
	for (const slug of candidates) {
		// Org-scoped: a write proposal must only resolve this org's provider app —
		// applying another tenant's tool-param defaults (workspace ids / creds) to a
		// write would be a cross-tenant breach (slugs are unique per-org, not global).
		const app = await getAppBySlugForOrg(db, slug, organizationId).catch(
			() => null,
		);
		if (app?.slug) {
			return {
				slug: app.slug,
				paramDefaults: parseToolParamDefaults(app.metadata),
			};
		}
	}
	return null;
}

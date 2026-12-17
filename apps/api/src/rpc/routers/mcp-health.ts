import { baseErrorConstructors } from "@tedix/api-contract/errors";
/**
 * MCP Health Check Router
 *
 * Connects to an app's MCP server and runs deterministic health checks:
 * connectivity, tool listing, schema validation, expected tools.
 *
 * One SDK v2 client pinned to 2026-07-28 per probe: the connect runs
 * `server/discover`, and every result is validated against the revision's wire
 * schemas (resultType, SEP-2549 freshness hints) before a check inspects it.
 * No LLM needed.
 */

import { implement } from "@orpc/server";
import { mcpHealthContract } from "@tedix/api-contract/contracts/mcp-health";
import { getManagementClient } from "@tedix/auth/client";
import {
	fetchConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	getAppBySlug,
	getAppBySlugForOrg,
	getAppsByOrganization,
} from "@tedix/db/queries/apps";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import {
	getTediById,
	getTediByIdForOrganization,
} from "@tedix/db/queries/tedi-reads";
import type { Tedi } from "@tedix/db/schema/tedis";
import {
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_SERVER_INFO_META_KEY,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import {
	FirstPartyMcpError,
	withFirstPartyMcp,
} from "../../lib/first-party-mcp";
import { buildMcpHost, buildMcpUrl } from "../../lib/mcp-client";
import { AUTHZ } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	withFleetAuthority,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

// =============================================================================
// MCP Client helpers
// =============================================================================

interface McpJsonRpcResponse {
	result?: unknown;
	error?: { message: string; code?: number; data?: unknown };
}

interface McpTool {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

interface McpResource {
	uri: string;
	name?: string;
}

interface McpResourceTemplate {
	uriTemplate: string;
	name?: string;
}

interface HealthCheckOptions {
	expectedTools?: string[];
	forceCodeMode?: boolean;
	resourceUri?: string;
	missingResourceUri?: string;
	tasksExtension?: "absent" | "present" | "ignore";
}

// =============================================================================
// Auth token resolution
// =============================================================================

export type AuthTokenResolution =
	| { status: "resolved"; token: string }
	| { status: "none" }
	| { status: "unavailable"; detail: string };

type ProbeTedi = Pick<Tedi, "organizationId" | "ownerUserId">;

interface AuthTokenLookup {
	getOrganization: typeof getOrganizationById;
	fetchUserToken: (
		connectionId: string,
		userId: string,
	) => ReturnType<typeof fetchConnectionToken>;
	fetchTenantToken: (
		connectionId: string,
		tenantId: string,
	) => ReturnType<typeof fetchTenantConnectionToken>;
}

function descopeAuthTokenLookup(context: BaseContext): AuthTokenLookup {
	const client = getManagementClient({
		DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_KEY: context.env.DESCOPE_MANAGEMENT_KEY,
		DESCOPE_BASE_URL: context.env.DESCOPE_BASE_URL,
	});
	return {
		getOrganization: getOrganizationById,
		fetchUserToken: (connectionId, userId) =>
			fetchConnectionToken(client, connectionId, userId),
		fetchTenantToken: (connectionId, tenantId) =>
			fetchTenantConnectionToken(client, connectionId, tenantId),
	};
}

function lookupUnavailable(error: unknown): AuthTokenResolution {
	const reason = error instanceof Error ? error.message : String(error);
	return {
		status: "unavailable",
		detail: `credential lookup unavailable: ${reason}`,
	};
}

/**
 * A failed token lookup is reported as `unavailable`, never as `none`: probing
 * without credentials would make a Descope outage look like the target server
 * rejecting auth.
 */
export async function resolveAuthToken(
	context: BaseContext,
	tedi: ProbeTedi | undefined,
	connectionId: string,
	scope: "tenant" | "user" = "tenant",
	lookup?: AuthTokenLookup,
): Promise<AuthTokenResolution> {
	if (!lookup && !context.env.DESCOPE_MANAGEMENT_KEY) return { status: "none" };
	const deps = lookup ?? descopeAuthTokenLookup(context);
	const toResolution = (
		token: { accessToken?: string } | null,
	): AuthTokenResolution =>
		token?.accessToken
			? { status: "resolved", token: token.accessToken }
			: { status: "none" };

	if (scope === "user") {
		if (!tedi?.ownerUserId) return { status: "none" };
		try {
			return toResolution(
				await deps.fetchUserToken(connectionId, tedi.ownerUserId),
			);
		} catch (error) {
			return lookupUnavailable(error);
		}
	}

	// tenant scope — look up org's descopeTenantId
	if (!tedi?.organizationId) return { status: "none" };
	const org = await deps.getOrganization(context.db, tedi.organizationId);
	if (!org?.descopeTenantId) return { status: "none" };

	try {
		let token = await deps.fetchTenantToken(connectionId, org.descopeTenantId);
		// Fallback to user-scoped if no tenant token
		if (!token && tedi.ownerUserId) {
			token = await deps.fetchUserToken(connectionId, tedi.ownerUserId);
		}
		return toResolution(token);
	} catch (error) {
		return lookupUnavailable(error);
	}
}

// =============================================================================
// Health check runner
// =============================================================================

interface CheckResult {
	name: string;
	passed: boolean;
	detail: string;
	durationMs: number;
	data?: Record<string, unknown>;
}

async function runCheck(
	name: string,
	fn: () => Promise<
		string | { detail: string; data?: Record<string, unknown> }
	>,
): Promise<CheckResult> {
	const start = Date.now();
	try {
		const result = await fn();
		if (typeof result === "string") {
			return {
				name,
				passed: true,
				detail: result,
				durationMs: Date.now() - start,
			};
		}
		return {
			name,
			passed: true,
			detail: result.detail,
			data: result.data,
			durationMs: Date.now() - start,
		};
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return { name, passed: false, detail: msg, durationMs: Date.now() - start };
	}
}

function hasCacheHint(result: unknown): result is {
	ttlMs: number;
	cacheScope: "private" | "public";
} {
	if (!result || typeof result !== "object") return false;
	const record = result as Record<string, unknown>;
	return (
		typeof record.ttlMs === "number" &&
		(record.cacheScope === "private" || record.cacheScope === "public")
	);
}

export async function runHealthChecks(
	mcpUrl: string,
	mcpHost: string,
	options: HealthCheckOptions = {},
	fetcher?: Fetcher,
	authHeaders?: Record<string, string>,
): Promise<CheckResult[]> {
	const results: CheckResult[] = [];
	const headers: Record<string, string> = {
		"X-Tedix-Host": mcpHost,
		...(options.forceCodeMode ? { "X-Tedix-Code-Mode": "force" } : {}),
		...authHeaders,
	};

	const doFetch = fetcher
		? (url: string, init: RequestInit) => fetcher.fetch(url, init)
		: globalThis.fetch.bind(globalThis);

	const connectStart = Date.now();
	try {
		await withFirstPartyMcp(
			{
				url: mcpUrl,
				fetch: doFetch,
				headers,
				clientName: "tedix-mcp-protocol-probe",
				probe: true,
			},
			async (request, client) => {
				results.push({
					name: "connect",
					passed: true,
					detail: `connected (modern ${MCP_MODERN_PROTOCOL_VERSION}, sessionless)`,
					durationMs: Date.now() - connectStart,
				});
				// A JSON-RPC error is an answer the checks inspect, not a failure.
				const rpc = async (
					method: string,
					params: Record<string, unknown> = {},
				): Promise<McpJsonRpcResponse> => {
					try {
						return { result: await request(method, params) };
					} catch (error) {
						if (error instanceof FirstPartyMcpError && error.rpcError) {
							return { error: error.rpcError };
						}
						throw error;
					}
				};
				await runProtocolChecks(
					results,
					rpc,
					client.getDiscoverResult(),
					mcpHost,
					options,
				);
			},
		);
	} catch (err: unknown) {
		// Only the connect can fail here; every later check catches its own.
		if (results.length === 0) {
			results.push({
				name: "connect",
				passed: false,
				detail: err instanceof Error ? err.message : String(err),
				durationMs: Date.now() - connectStart,
			});
		}
	}
	return results;
}

async function runProtocolChecks(
	results: CheckResult[],
	rpc: (
		method: string,
		params?: Record<string, unknown>,
	) => Promise<McpJsonRpcResponse>,
	discovered: unknown,
	mcpHost: string,
	options: HealthCheckOptions,
): Promise<void> {
	let tools: McpTool[] = [];
	let discoveredCapabilities: Record<string, unknown> | undefined;

	results.push(
		await runCheck("server-discover", async () => {
			// The pinned connect already required a 2026-07-28 `resultType:
			// "complete"` discover result that advertises the revision.
			if (!discovered || typeof discovered !== "object") {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "server/discover result was not retained",
				});
			}
			const result = discovered as Record<string, unknown>;
			const supportedVersions = Array.isArray(result.supportedVersions)
				? result.supportedVersions
				: [];
			if (!supportedVersions.includes(MCP_MODERN_PROTOCOL_VERSION)) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: `server/discover does not advertise ${MCP_MODERN_PROTOCOL_VERSION}`,
				});
			}
			discoveredCapabilities =
				result.capabilities && typeof result.capabilities === "object"
					? (result.capabilities as Record<string, unknown>)
					: {};
			return {
				detail: `${supportedVersions.length} protocol versions advertised`,
				data: {
					supportedVersions,
					serverInfo: (result._meta as Record<string, unknown> | undefined)?.[
						MCP_SERVER_INFO_META_KEY
					],
					capabilities: discoveredCapabilities,
				},
			};
		}),
	);

	results.push(
		await runCheck("tasks-extension", async () => {
			const expectation = options.tasksExtension ?? "absent";
			if (expectation === "ignore") {
				return "tasks extension advertisement ignored";
			}

			const extensions =
				discoveredCapabilities?.extensions &&
				typeof discoveredCapabilities.extensions === "object"
					? (discoveredCapabilities.extensions as Record<string, unknown>)
					: {};
			const advertised = extensions[MCP_TASKS_EXTENSION] !== undefined;

			if (expectation === "present" && !advertised) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "server/discover does not advertise MCP Tasks",
				});
			}
			if (expectation === "absent" && advertised) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message:
						"server/discover advertises MCP Tasks on a surface this probe expected to have no mounted Tasks handlers",
				});
			}
			return advertised
				? "MCP Tasks extension advertised"
				: "MCP Tasks extension not advertised";
		}),
	);
	// 2. List tools
	results.push(
		await runCheck("list-tools", async () => {
			const data = await rpc("tools/list");
			if (data.error)
				throw baseErrorConstructors.BAD_GATEWAY({
					message: data.error.message,
				});
			const res = data.result as { tools?: McpTool[] };
			tools = res?.tools ?? [];
			if (tools.length === 0)
				throw baseErrorConstructors.BAD_GATEWAY({ message: "No tools found" });
			if (!hasCacheHint(data.result)) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "tools/list result is missing ttlMs/cacheScope",
				});
			}
			return {
				detail: `${tools.length} tools available`,
				data: { toolCount: tools.length },
			};
		}),
	);

	// 3. List resources
	results.push(
		await runCheck("list-resources", async () => {
			const data = await rpc("resources/list");
			if (data.error) return "resources not supported (OK for some servers)";
			if (!hasCacheHint(data.result)) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: "resources/list result is missing ttlMs/cacheScope",
				});
			}
			const res = data.result as { resources?: McpResource[] };
			return `${res?.resources?.length ?? 0} resources`;
		}),
	);

	// 4. Validate tool schemas
	results.push(
		await runCheck("tool-schemas-valid", async () => {
			const invalid: string[] = [];
			for (const tool of tools) {
				if (!tool.inputSchema || typeof tool.inputSchema !== "object") {
					invalid.push(tool.name);
				}
			}
			if (invalid.length > 0) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: `${invalid.length} tools have invalid schemas: ${invalid.slice(0, 5).join(", ")}`,
				});
			}
			return `all ${tools.length} tool schemas valid`;
		}),
	);

	// 5. Check expected tools (if provided)
	if (options.expectedTools && options.expectedTools.length > 0) {
		results.push(
			await runCheck("expected-tools-present", async () => {
				const toolNames = tools.map((t) => t.name);
				const missing =
					options.expectedTools?.filter((e) => !toolNames.includes(e)) ?? [];
				if (missing.length > 0) {
					throw baseErrorConstructors.BAD_GATEWAY({
						message: `Missing tools: ${missing.join(", ")}`,
					});
				}
				return `all ${options.expectedTools?.length ?? 0} expected tools present`;
			}),
		);
	}

	results.push(
		await runCheck("list-resource-templates", async () => {
			const data = await rpc("resources/templates/list");
			if (data.error)
				throw baseErrorConstructors.BAD_GATEWAY({
					message: data.error.message,
				});
			if (!hasCacheHint(data.result)) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message:
						"resources/templates/list result is missing ttlMs/cacheScope",
				});
			}
			const res = data.result as {
				resourceTemplates?: McpResourceTemplate[];
			};
			return {
				detail: `${res.resourceTemplates?.length ?? 0} resource templates`,
				data: {
					resourceTemplates: (res.resourceTemplates ?? []).map(
						(t) => t.uriTemplate,
					),
				},
			};
		}),
	);

	const resourceUri = options.resourceUri;
	if (resourceUri) {
		results.push(
			await runCheck("read-resource", async () => {
				const data = await rpc("resources/read", { uri: resourceUri });
				if (data.error)
					throw baseErrorConstructors.BAD_GATEWAY({
						message: data.error.message,
					});
				if (!hasCacheHint(data.result)) {
					throw baseErrorConstructors.BAD_GATEWAY({
						message: "resources/read result is missing ttlMs/cacheScope",
					});
				}
				const res = data.result as { contents?: unknown[] };
				if (!Array.isArray(res.contents) || res.contents.length === 0) {
					throw baseErrorConstructors.BAD_GATEWAY({
						message: "resources/read returned no contents",
					});
				}
				return `read ${resourceUri}`;
			}),
		);
	}

	const missingResourceUri =
		options.missingResourceUri ??
		`ui://widgets/mcp-app/${mcpHost.split(".")[0]}/missing-protocol-probe.txt`;
	results.push(
		await runCheck("missing-resource-error", async () => {
			const data = await rpc("resources/read", {
				uri: missingResourceUri,
			});
			if (data.error?.code !== -32602) {
				throw baseErrorConstructors.BAD_GATEWAY({
					message: `expected -32602 for missing resource, got ${data.error?.code ?? "success"}`,
				});
			}
			return {
				detail: "missing resources fail with JSON-RPC InvalidParams",
				data: { uri: missingResourceUri, error: data.error },
			};
		}),
	);
	// 6. Server info
	results.push(
		await runCheck(
			"server-info",
			async () => `modern ${MCP_MODERN_PROTOCOL_VERSION} probe successful`,
		),
	);
}

// =============================================================================
// Router
// =============================================================================

const mcpHealthOs = implement(mcpHealthContract).$context<BaseContext>();
const authed = mcpHealthOs.use(withAuth).use(withFleetAuthority);

function isServiceOrPlatformPrincipal(context: BaseContext): boolean {
	return context.authType === "service-binding" || isPlatformPrincipal(context);
}

function assertCanProbeApp(
	context: BaseContext,
	app: unknown,
	appOrganizationId: string | null,
): void {
	if (!app) {
		throw createError(ErrorCodes.NOT_FOUND, "App not found");
	}
	if (isServiceOrPlatformPrincipal(context)) return;
	if (!context.organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
	}
	if (appOrganizationId !== context.organizationId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"App does not belong to caller organization",
		);
	}
}

export async function resolveHealthProbeApp(
	context: BaseContext,
	appSlug: string,
	lookup: {
		global: typeof getAppBySlug;
		forOrganization: typeof getAppBySlugForOrg;
		listForOrganization: typeof getAppsByOrganization;
	} = {
		global: getAppBySlug,
		forOrganization: getAppBySlugForOrg,
		listForOrganization: getAppsByOrganization,
	},
) {
	if (isServiceOrPlatformPrincipal(context)) {
		return lookup.global(context.db, appSlug);
	}
	if (!context.organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
	}
	// Slugs are unique only inside an organization. A bare lookup can resolve a
	// same-slug app owned by another tenant and then reject a legitimate installed
	// app, or — if this guard ever changed — probe the wrong tenant's configuration.
	const direct = await lookup.forOrganization(
		context.db,
		appSlug,
		context.organizationId,
	);
	if (direct) return direct;

	// Connection references name the platform source app (for example `initech`),
	// while catalog installation materializes a tenant proxy with its own slug
	// (for example `initech-acme`). Probe that tenant-owned proxy: it is the
	// service the organization actually installed and the endpoint that exposes
	// the inherited tool inventory.
	const sourceSlug = appSlug.trim().toLowerCase();
	const proxies = (
		await lookup.listForOrganization(context.db, context.organizationId)
	)
		.filter((candidate) => {
			const metadata = candidate.metadata as Record<string, unknown> | null;
			const mcpConfig = metadata?.mcpConfig as
				| Record<string, unknown>
				| undefined;
			const aggregateApps = mcpConfig?.aggregateApps;
			return (
				Array.isArray(aggregateApps) &&
				aggregateApps.some(
					(entry) =>
						entry !== null &&
						typeof entry === "object" &&
						typeof (entry as { slug?: unknown }).slug === "string" &&
						(entry as { slug: string }).slug.trim().toLowerCase() ===
							sourceSlug,
				)
			);
		})
		.sort((left, right) => left.slug.localeCompare(right.slug));
	return proxies[0] ?? null;
}

function buildServiceMcpHeaders(
	context: BaseContext,
	options: { organizationId?: string | null; tediId?: string | null },
): Record<string, string> {
	const serviceToken = (
		context.env as CloudflareEnv & {
			PLATFORM_SERVICE_TOKEN?: string;
		}
	).PLATFORM_SERVICE_TOKEN;

	return {
		"X-Service-Binding": "true",
		...(serviceToken ? { Authorization: `Bearer ${serviceToken}` } : {}),
		...(options.organizationId
			? { "X-Tedix-Org-Id": options.organizationId }
			: {}),
		...(options.tediId ? { "X-Tedix-Tedi-Id": options.tediId } : {}),
	};
}

interface ProbeTediLookup {
	global: typeof getTediById;
	forOrganization: typeof getTediByIdForOrganization;
}

/**
 * A member may name only a tedi of their own organization: its id selects the
 * credentials (and the service header identity) the probe runs with.
 */
export async function resolveProbeTedi(
	context: BaseContext,
	tediId: string,
	lookup: ProbeTediLookup = {
		global: getTediById,
		forOrganization: getTediByIdForOrganization,
	},
): Promise<ProbeTedi | undefined> {
	if (isServiceOrPlatformPrincipal(context)) {
		return lookup.global(context.db, tediId);
	}
	if (!context.organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
	}
	const tedi = await lookup.forOrganization(
		context.db,
		tediId,
		context.organizationId,
	);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	return tedi;
}

export async function resolveProbeAuth(
	context: BaseContext,
	request: {
		authStrategy: "auto" | "service" | "connection" | "none";
		connectionId?: string;
		tediId?: string;
		scope?: "tenant" | "user";
	},
	app: { organizationId?: string | null; metadata: unknown } | null,
	lookup?: { tedi?: ProbeTediLookup; tokens?: AuthTokenLookup },
): Promise<{
	authHeaders?: Record<string, string>;
	credential?: AuthTokenResolution;
}> {
	const { authStrategy, connectionId, tediId, scope } = request;
	if (authStrategy === "none") return {};
	const tedi = tediId
		? await resolveProbeTedi(context, tediId, lookup?.tedi)
		: undefined;
	const serviceHeaders = () =>
		buildServiceMcpHeaders(context, {
			organizationId: app?.organizationId,
			tediId,
		});
	const connectionCredential = (id: string) =>
		resolveAuthToken(context, tedi, id, scope ?? "tenant", lookup?.tokens);

	if (authStrategy === "service") return { authHeaders: serviceHeaders() };
	if (authStrategy === "connection" && connectionId && tediId) {
		return { credential: await connectionCredential(connectionId) };
	}
	if (authStrategy === "auto") {
		if (isProtectedMcpApp(app)) return { authHeaders: serviceHeaders() };
		if (connectionId && tediId) {
			return { credential: await connectionCredential(connectionId) };
		}
	}
	return {};
}

function isProtectedMcpApp(app: { metadata: unknown } | null): boolean {
	const metadata =
		app?.metadata && typeof app.metadata === "object"
			? (app.metadata as Record<string, unknown>)
			: null;
	const mcpConfig =
		metadata?.mcpConfig && typeof metadata.mcpConfig === "object"
			? (metadata.mcpConfig as Record<string, unknown>)
			: null;
	const authMode = mcpConfig?.authMode ?? "authenticated";
	return authMode === "authenticated" || authMode === "proxy-target";
}

function isCodeModeApp(app: { metadata: unknown } | null): boolean {
	const metadata =
		app?.metadata && typeof app.metadata === "object"
			? (app.metadata as Record<string, unknown>)
			: null;
	const mcpConfig =
		metadata?.mcpConfig && typeof metadata.mcpConfig === "object"
			? (metadata.mcpConfig as Record<string, unknown>)
			: null;
	return mcpConfig?.codeMode === true;
}

export function credentialLookupUnavailableResult(
	appSlug: string,
	mcpHost: string,
	detail: string,
) {
	return {
		app: appSlug,
		url: `https://${mcpHost}/mcp`,
		toolCount: null,
		status: "unavailable" as const,
		allPassed: false,
		passCount: 0,
		failCount: 1,
		totalDurationMs: 0,
		checks: [
			{
				name: "credential-lookup",
				passed: false,
				detail,
				durationMs: 0,
			},
		],
	};
}

export const mcpHealthContractRouter = mcpHealthOs.router({
	run: authed.run.use(AUTHZ.appsRead).handler(async ({ input, context }) => {
		const {
			appSlug,
			expectedTools,
			connectionId,
			tediId,
			scope,
			authStrategy = "auto",
			resourceUri,
			missingResourceUri,
			tasksExtension,
		} = input;

		const mcpBaseUrl = context.env.MCP_URL;
		if (!mcpBaseUrl) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"MCP health checks are not available in this environment",
			);
		}

		const app = await resolveHealthProbeApp(context, appSlug);
		assertCanProbeApp(
			context,
			app,
			(app as { organizationId?: string | null } | null)?.organizationId ??
				null,
		);
		const probeAuth = await resolveProbeAuth(
			context,
			{ authStrategy, connectionId, tediId, scope },
			app,
		);
		let authHeaders = probeAuth.authHeaders;
		const credential = probeAuth.credential;
		const mcpUrl = buildMcpUrl(mcpBaseUrl);
		const mcpHost = buildMcpHost(appSlug, mcpBaseUrl);
		if (credential?.status === "unavailable") {
			return credentialLookupUnavailableResult(
				appSlug,
				mcpHost,
				credential.detail,
			);
		}
		if (credential?.status === "resolved") {
			authHeaders = { Authorization: `Bearer ${credential.token}` };
		}
		const mcpService = context.env.MCP_SERVICE;
		const overallStart = Date.now();
		const checks = await runHealthChecks(
			mcpUrl,
			mcpHost,
			{
				expectedTools,
				forceCodeMode: isCodeModeApp(app),
				resourceUri,
				missingResourceUri,
				tasksExtension,
			},
			mcpService,
			authHeaders,
		);
		const totalDurationMs = Date.now() - overallStart;

		const passCount = checks.filter((c) => c.passed).length;
		const failCount = checks.filter((c) => !c.passed).length;
		const listToolsCheck = checks.find((check) => check.name === "list-tools");
		const toolCount =
			listToolsCheck?.passed &&
			typeof listToolsCheck.data?.toolCount === "number"
				? listToolsCheck.data.toolCount
				: null;

		return {
			app: appSlug,
			url: `https://${mcpHost}/mcp`,
			toolCount,
			status: "checked" as const,
			allPassed: failCount === 0,
			passCount,
			failCount,
			totalDurationMs,
			checks,
		};
	}),
});

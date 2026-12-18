import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DbClient } from "@tedix/db/client";
import { coreDb } from "@tedix/db/core-store/scope";
import type { McpScanResult } from "@tedix/db/queries/catalog/health-metrics";
import { projectCatalogToolsFromBaseApp } from "@tedix/db/queries/catalog/catalog-surface-sync";
import type {
	CatalogToolSource,
	ErrorClass,
	HealthStatus,
	TransportType,
} from "@tedix/db/schema/catalog";
import { boundedText } from "../lib/bounded-text";
import { externalCatalogScanHeaders } from "../lib/catalog-internal-scan";
import type { FetchFn } from "../lib/mcp-client-connect";
import type { McpSkillManifest } from "../lib/mcp-client-listing";
import { connectMcpServer } from "../lib/mcp-client-scan";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { exchangeScanClientCredentials } from "./mcp-scan-auth";
import {
	classifySuccessfulMcpScan,
	getMcpScanWorkflowListTruncation,
	MCP_SCAN_WORKFLOW_LIST_LIMITS,
	type McpScanListTruncation,
} from "./mcp-scan-diagnostics";
import {
	classifyError,
	classifyErrorCode,
	getStatusFromErrorClass,
} from "./mcp-scan-errors";

/** Minimal app info needed for scanning - keeps step output small */
export interface AppScanInfo {
	id: string;
	name: string;
	baseUrl: string | null;
	mcpEndpointNormalized: string;
	toolSource: CatalogToolSource;
	healthStatus?: HealthStatus | null;
	scanAuthHeaders?: string | null; // Encrypted auth headers (snapshot, may expire)
	scanConnectionId?: string | null; // Vault connection ID for fresh token resolution
	scanConnectionHeader?: string | null;
	scanConnectionTemplate?: string | null;
	scanOrganizationId?: string | null;
	// When set, exchange the vault-resolved `client_id:client_secret` for a fresh
	// Bearer at this OAuth2 token endpoint (client_credentials) before templating.
	scanClientCredentialsTokenUrl?: string | null;
	// Existing protocol feature values (for preserving across failed scans)
	protocolVersion?: string | null;
	supportsResources?: boolean | null;
	supportsPrompts?: boolean | null;
	supportsSampling?: boolean | null;
	supportsRoots?: boolean | null;
}

type ScanTool = NonNullable<McpScanResult["tools"]>[number];
type ScanResource = NonNullable<McpScanResult["resources"]>[number];
type ScanResourceTemplate = NonNullable<
	McpScanResult["resourceTemplates"]
>[number];

export type ScanResultWithCompleteness = McpScanResult & {
	skills?: McpSkillManifest[];
	listsTruncated?: McpScanListTruncation;
	/** The scan could not run because the app is not configured to be scanned. */
	skipped?: { reason: string };
};

interface PublicMcpManifest {
	url: string;
	name?: string;
	version?: string;
	protocolVersion?: string;
	description?: string;
	tools: ScanTool[];
	resources: ScanResource[];
	prompts: NonNullable<McpScanResult["prompts"]>;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: undefined;
}

function manifestUrlCandidates(endpoint: string): string[] {
	const candidates = new Set<string>();
	const endpointUrl = new URL(endpoint);
	candidates.add(new URL("/.well-known/mcp.json", endpointUrl.origin).href);

	if (endpointUrl.pathname !== "/") {
		const pathBase = new URL(endpointUrl.href);
		if (!pathBase.pathname.endsWith("/")) {
			pathBase.pathname = `${pathBase.pathname}/`;
		}
		candidates.add(new URL(".well-known/mcp.json", pathBase).href);
	}

	return Array.from(candidates);
}

function parsePublicMcpManifest(
	url: string,
	payload: unknown,
): PublicMcpManifest | null {
	if (!isRecord(payload)) return null;

	const rawTools = Array.isArray(payload.tools) ? payload.tools : [];
	const tools = rawTools.filter(isRecord).reduce<ScanTool[]>((acc, tool) => {
		const name = stringValue(tool.name);
		if (!name) return acc;
		const inputSchema = isRecord(tool.inputSchema)
			? tool.inputSchema
			: undefined;
		const outputSchema = isRecord(tool.outputSchema)
			? tool.outputSchema
			: undefined;
		acc.push({
			name,
			title: stringValue(tool.title),
			description: stringValue(tool.description),
			inputSchema,
			outputSchema,
			_meta: {
				"com.tedix/source": "mcp-manifest",
				"com.tedix/manifestUrl": url,
			},
		});
		return acc;
	}, []);

	const rawResources = Array.isArray(payload.resources)
		? payload.resources
		: [];
	const resources = rawResources
		.filter(isRecord)
		.reduce<ScanResource[]>((acc, resource) => {
			const uri = stringValue(resource.uri);
			if (!uri) return acc;
			acc.push({
				uri,
				name: stringValue(resource.name),
				title: stringValue(resource.title),
				description: stringValue(resource.description),
				mimeType: stringValue(resource.mimeType),
				_meta: {
					"com.tedix/source": "mcp-manifest",
					"com.tedix/manifestUrl": url,
				},
			});
			return acc;
		}, []);

	const rawPrompts = Array.isArray(payload.prompts) ? payload.prompts : [];
	const prompts = rawPrompts
		.filter(isRecord)
		.reduce<NonNullable<McpScanResult["prompts"]>>((acc, prompt) => {
			const name = stringValue(prompt.name);
			if (!name) return acc;
			const rawArguments = Array.isArray(prompt.arguments)
				? prompt.arguments
				: [];
			acc.push({
				name,
				description: stringValue(prompt.description),
				arguments: rawArguments.filter(isRecord).map((argument) => ({
					name: stringValue(argument.name) ?? "argument",
					description: stringValue(argument.description),
					required:
						typeof argument.required === "boolean"
							? argument.required
							: undefined,
				})),
			});
			return acc;
		}, []);

	if (tools.length === 0 && resources.length === 0 && prompts.length === 0) {
		return null;
	}

	return {
		url,
		name: stringValue(payload.name),
		version: stringValue(payload.version),
		protocolVersion:
			stringValue(payload.mcp_version) ?? stringValue(payload.protocolVersion),
		description: stringValue(payload.description),
		tools,
		resources,
		prompts,
	};
}

async function fetchPublicMcpManifest(
	endpoint: string,
	timeoutMs: number,
): Promise<PublicMcpManifest | null> {
	const manifestTimeoutMs = Math.min(timeoutMs, 5000);
	for (const url of manifestUrlCandidates(endpoint)) {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), manifestTimeoutMs);
		try {
			const response = await fetch(url, {
				headers: {
					Accept: "application/json",
					"User-Agent": "tedix-mcp-scanner/1.0",
				},
				signal: controller.signal,
			});
			if (!response.ok) continue;
			const manifest = parsePublicMcpManifest(
				url,
				JSON.parse(await boundedText(response)),
			);
			if (manifest) return manifest;
		} catch (error) {
			console.warn(`[MCP Scan] Failed to read public MCP manifest at ${url}`, {
				exception: safeExceptionTopology(error),
			});
		} finally {
			clearTimeout(timeout);
		}
	}
	return null;
}

function scanResultFromPublicManifest(
	base: Omit<McpScanResult, "capabilities" | "instructions">,
	manifest: PublicMcpManifest,
): ScanResultWithCompleteness {
	return {
		...base,
		serverName: manifest.name,
		serverVersion: manifest.version,
		capabilities: {
			manifestUrl: manifest.url,
			manifestDeclared: true,
		},
		instructions: manifest.description,
		toolCount: manifest.tools.length,
		resourceCount: manifest.resources.length,
		promptCount: manifest.prompts.length,
		resourceTemplateCount: 0,
		tools: manifest.tools.slice(0, MCP_SCAN_WORKFLOW_LIST_LIMITS.tools),
		resources: manifest.resources.slice(
			0,
			MCP_SCAN_WORKFLOW_LIST_LIMITS.resources,
		),
		resourceTemplates: [],
		prompts: manifest.prompts.slice(0, MCP_SCAN_WORKFLOW_LIST_LIMITS.prompts),
		listsTruncated: getMcpScanWorkflowListTruncation({
			tools: manifest.tools.length,
			resources: manifest.resources.length,
			prompts: manifest.prompts.length,
		}),
		protocolVersion: manifest.protocolVersion,
		supportsResources: manifest.resources.length > 0,
		supportsPrompts: manifest.prompts.length > 0,
	};
}

/**
 * Scan a single app's MCP server using the direct MCP client
 *
 * Uses the lib/mcp-client directly instead of going through the Agent DO.
 * This provides:
 * - Reliable operation from Workflow context
 * - Full tool/resource/prompt schema extraction
 * - Proper OAuth detection
 */
export async function scanApp(
	env: CloudflareEnv,
	app: AppScanInfo,
	timeout: number,
	fetchFn?: FetchFn,
): Promise<ScanResultWithCompleteness> {
	const endpoint = app.mcpEndpointNormalized;
	const checkedAt = new Date().toISOString();

	console.log(`[MCP Scan] Scanning: ${app.name} (${endpoint})`);

	try {
		// Resolve auth headers: prefer fresh vault token over static snapshot
		let authHeaders: Record<string, string> | undefined;
		let resolvedVaultHeaders = false;

		if (!fetchFn && app.scanConnectionId && app.scanOrganizationId) {
			// Vault-based resolution: Descope user credential → tenant credential
			try {
				authHeaders = externalCatalogScanHeaders(
					await resolveVaultToken(env, app),
					env.PLATFORM_SERVICE_TOKEN,
				);
				resolvedVaultHeaders = !!authHeaders;
				if (authHeaders) {
					console.log(
						`[MCP Scan] Resolved fresh token for ${app.name} via vault (${app.scanConnectionId})`,
					);
				}
			} catch (e) {
				console.warn(
					`[MCP Scan] Vault token resolution failed for ${app.name}`,
					{ exception: safeExceptionTopology(e) },
				);
			}
		}

		// Fallback: decrypt static auth headers snapshot
		if (
			!fetchFn &&
			!authHeaders &&
			app.scanAuthHeaders &&
			env.SECRETS_MASTER_KEY
		) {
			try {
				const { decryptCatalogAppSecret } =
					await import("@tedix/db/utils/secrets-encryption");
				const decrypted = await decryptCatalogAppSecret(
					env.SECRETS_MASTER_KEY,
					app.id,
					app.scanAuthHeaders,
				);
				authHeaders = externalCatalogScanHeaders(
					JSON.parse(decrypted) as Record<string, string>,
					env.PLATFORM_SERVICE_TOKEN,
				);
			} catch (e) {
				console.warn(
					`[MCP Scan] Failed to decrypt auth headers for ${app.name}`,
					{ exception: safeExceptionTopology(e) },
				);
			}
		}

		const result = await connectMcpServer(endpoint, {
			timeout,
			headers: authHeaders,
			fetchFn,
		});

		// If vault resolution succeeded, refresh the encrypted snapshot so it stays warm
		if (resolvedVaultHeaders && authHeaders && env.SECRETS_MASTER_KEY) {
			try {
				const { encryptCatalogAppSecret } =
					await import("@tedix/db/utils/secrets-encryption");
				const { updateCatalogAppScanAuth } =
					await import("@tedix/db/queries/catalog/get-app");
				const snapshotDb = coreDb(env);
				const encrypted = await encryptCatalogAppSecret(
					env.SECRETS_MASTER_KEY,
					app.id,
					JSON.stringify(authHeaders),
				);
				await updateCatalogAppScanAuth(snapshotDb, app.id, encrypted);
			} catch {
				// Non-critical — snapshot refresh is best-effort
			}
		}

		if (result.success && result.serverInfo) {
			// Successful connection (initialize worked)
			const serverInfo = result.serverInfo;
			const completeness = getMcpScanWorkflowListTruncation(
				{
					tools: serverInfo.tools.length,
					resources: serverInfo.resources.length,
					resourceTemplates: serverInfo.resourceTemplates.length,
					prompts: serverInfo.prompts.length,
					skills: serverInfo.skills.length,
				},
				serverInfo.listsTruncated,
			);
			const diagnostics = classifySuccessfulMcpScan({
				partialAuth: result.partialAuth,
				listsTruncated: completeness,
				connectTimeMs: result.connectTimeMs,
				methodErrors: serverInfo.methodErrors,
				toolCount: serverInfo.tools.length,
				resourceCount: serverInfo.resources.length,
				resourceTemplateCount: serverInfo.resourceTemplates.length,
				promptCount: serverInfo.prompts.length,
				skillCount: serverInfo.skills.length,
			});
			const status = diagnostics.status;

			// Extract MCP protocol feature support from server capabilities
			const caps = serverInfo.capabilities as
				| Record<string, unknown>
				| undefined;
			const protocolVersion = serverInfo.protocolVersion ?? undefined;
			const supportsResources =
				!!caps?.resources || serverInfo.resources.length > 0;
			const supportsPrompts = !!caps?.prompts || serverInfo.prompts.length > 0;
			const supportsSampling = !!caps?.sampling;
			const supportsRoots = !!caps?.roots;

			console.log(
				`[MCP Scan] Success: ${app.name} - ${status}, ` +
					`${serverInfo.tools.length} tools, ` +
					`${serverInfo.resources.length} resources, ` +
					`${serverInfo.prompts.length} prompts, ` +
					`protocol=${protocolVersion ?? "unknown"}` +
					diagnostics.logSuffix,
			);

			return {
				status,
				connectTimeMs: result.connectTimeMs,
				totalTimeMs: result.totalTimeMs,
				transportUsed: result.transport as TransportType,
				authState: diagnostics.authState,
				serverName: serverInfo.name,
				serverVersion: serverInfo.version,
				capabilities: serverInfo.capabilities as Record<string, unknown>,
				instructions: serverInfo.instructions,
				errorMessage: diagnostics.errorMessage,
				errorClass: diagnostics.errorClass,
				toolCount: completeness.tools ? undefined : serverInfo.tools.length,
				resourceCount: completeness.resources
					? undefined
					: serverInfo.resources.length,
				promptCount: completeness.prompts
					? undefined
					: serverInfo.prompts.length,
				resourceTemplateCount: completeness.resourceTemplates
					? undefined
					: serverInfo.resourceTemplates.length,
				tools: serverInfo.tools
					.slice(0, MCP_SCAN_WORKFLOW_LIST_LIMITS.tools)
					.map((t) => {
						const tool = t as typeof t & Partial<ScanTool>;
						return {
							name: tool.name,
							title: tool.title,
							description: tool.description,
							inputSchema: tool.inputSchema as
								| Record<string, unknown>
								| undefined,
							outputSchema: tool.outputSchema,
							icons: tool.icons,
							execution: tool.execution,
							_meta: tool._meta,
							annotations: tool.annotations,
						};
					}),
				resources: serverInfo.resources
					.slice(0, MCP_SCAN_WORKFLOW_LIST_LIMITS.resources)
					.map((r) => {
						const resource = r as typeof r & Partial<ScanResource>;
						return {
							uri: resource.uri,
							name: resource.name,
							title: resource.title,
							description: resource.description,
							mimeType: resource.mimeType,
							icons: resource.icons,
							annotations: resource.annotations,
							_meta: resource._meta,
						};
					}),
				resourceTemplates: serverInfo.resourceTemplates
					.slice(0, MCP_SCAN_WORKFLOW_LIST_LIMITS.resourceTemplates)
					.map((rt) => {
						const template = rt as typeof rt & Partial<ScanResourceTemplate>;
						return {
							name: template.name,
							title: template.title,
							uriTemplate: template.uriTemplate,
							description: template.description,
							mimeType: template.mimeType,
							icons: template.icons,
							annotations: template.annotations,
							_meta: template._meta,
						};
					}),
				prompts: serverInfo.prompts
					.slice(0, MCP_SCAN_WORKFLOW_LIST_LIMITS.prompts)
					.map((p) => ({
						name: p.name,
						description: p.description,
						arguments: p.arguments,
					})),
				skills: serverInfo.skills.slice(
					0,
					MCP_SCAN_WORKFLOW_LIST_LIMITS.skills,
				),
				protocolVersion,
				listsTruncated: completeness,
				supportsResources,
				supportsPrompts,
				supportsSampling,
				supportsRoots,
				checkedAt,
			};
		}

		if (result.errorCode === "NOT_CONFIGURED") {
			console.log(`[MCP Scan] Skipped: ${app.name} - ${result.error}`);
			return {
				status: "unknown",
				authState: "none",
				checkedAt,
				skipped: { reason: result.error ?? "Not configured" },
			};
		}

		// Handle WAF blocks distinctly from auth
		if (result.wafProvider) {
			const manifest = fetchFn
				? null
				: await fetchPublicMcpManifest(endpoint, timeout);
			if (manifest) {
				console.log(
					`[MCP Scan] WAF blocked: ${app.name}; using public manifest ${manifest.url} with ${manifest.tools.length} tools`,
				);
				return scanResultFromPublicManifest(
					{
						status: "blocked",
						connectTimeMs: result.connectTimeMs,
						totalTimeMs: result.totalTimeMs,
						transportUsed: result.transport as TransportType,
						authState: "none",
						errorMessage: `Blocked by ${result.wafProvider}`,
						errorClass: "waf" as ErrorClass,
						checkedAt,
					},
					manifest,
				);
			}

			console.log(
				`[MCP Scan] WAF blocked: ${app.name} (${result.wafProvider})`,
			);
			return {
				status: "blocked",
				connectTimeMs: result.connectTimeMs,
				totalTimeMs: result.totalTimeMs,
				transportUsed: result.transport as TransportType,
				authState: "none",
				errorMessage: `Blocked by ${result.wafProvider}`,
				errorClass: "waf" as ErrorClass,
				checkedAt,
			};
		}

		// Handle real auth requirement
		if (result.requiresAuth) {
			const manifest = fetchFn
				? null
				: await fetchPublicMcpManifest(endpoint, timeout);
			if (manifest) {
				console.log(
					`[MCP Scan] Auth required: ${app.name}; using public manifest ${manifest.url} with ${manifest.tools.length} tools`,
				);
				return scanResultFromPublicManifest(
					{
						status: "requires_auth",
						connectTimeMs: result.connectTimeMs,
						totalTimeMs: result.totalTimeMs,
						transportUsed: result.transport as TransportType,
						authState: "required",
						errorMessage: result.error,
						errorClass: "auth" as ErrorClass,
						checkedAt,
					},
					manifest,
				);
			}

			console.log(`[MCP Scan] Auth required: ${app.name}`);
			return {
				status: "requires_auth",
				connectTimeMs: result.connectTimeMs,
				totalTimeMs: result.totalTimeMs,
				transportUsed: result.transport as TransportType,
				authState: "required",
				errorMessage: result.error,
				errorClass: "auth" as ErrorClass,
				checkedAt,
			};
		}

		// Other errors
		const errorClass = classifyErrorCode(result.errorCode);
		const status = getStatusFromErrorClass(errorClass);

		console.log(
			`[MCP Scan] Failed: ${app.name} - ${status} (${errorClass}): ${result.error}`,
		);

		return {
			status,
			connectTimeMs: result.connectTimeMs,
			totalTimeMs: result.totalTimeMs,
			transportUsed: result.transport as TransportType,
			authState: "none",
			errorMessage: result.error,
			errorClass,
			checkedAt,
		};
	} catch (error) {
		// Unexpected error
		const errorMessage = error instanceof Error ? error.message : String(error);
		const errorClass = classifyError(error);
		const status = getStatusFromErrorClass(errorClass);

		console.error(
			`[MCP Scan] Unexpected error for ${app.name}: ${errorMessage}`,
		);

		return {
			status,
			errorMessage,
			errorClass,
			authState: "none",
			checkedAt,
		};
	}
}

/**
 * Project a Tedix-owned catalog entry directly from the linked base app.
 */
export async function projectApp(
	app: AppScanInfo,
	db: DbClient,
): Promise<McpScanResult> {
	const startedAt = Date.now();
	const checkedAt = new Date().toISOString();
	console.log(
		`[MCP Scan] Projecting Tedix catalog app: ${app.name} (${app.toolSource})`,
	);

	const projection = await projectCatalogToolsFromBaseApp(db, app.id);
	const status =
		app.healthStatus === "healthy" || app.healthStatus === "degraded"
			? app.healthStatus
			: "requires_auth";

	return {
		status,
		totalTimeMs: Date.now() - startedAt,
		authState: status === "requires_auth" ? "required" : "none",
		serverName: projection.sourceAppSlug,
		toolCount: projection.activeTools,
		resourceCount: 0,
		promptCount: 0,
		resourceTemplateCount: 0,
		capabilities: { tools: { listChanged: true } },
		checkedAt,
	};
}

/**
 * Resolve a fresh token from the vault for an app with scanConnectionId.
 * Resolution chain: Descope user-scoped tokens from org owners/admins,
 * then Descope tenant-scoped tokens.
 */
async function resolveVaultToken(
	env: CloudflareEnv,
	app: AppScanInfo,
): Promise<Record<string, string> | undefined> {
	const connectionId = app.scanConnectionId!;
	const orgId = app.scanOrganizationId!;
	const header = app.scanConnectionHeader || "Authorization";
	const template = app.scanConnectionTemplate || "{token}";

	const db = coreDb(env);
	let resolvedToken: string | undefined;

	if (env.DESCOPE_MANAGEMENT_KEY) {
		const { getManagementClient } = await import("@tedix/auth/client");
		const { fetchConnectionToken, fetchTenantConnectionToken } =
			await import("@tedix/auth/connections");
		const { getOrganizationById } =
			await import("@tedix/db/queries/organizations");
		const { getMembersByOrganization } =
			await import("@tedix/db/queries/member-memberships");

		const descopeClient = getManagementClient({
			DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
			DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
			DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
		});

		const org = await getOrganizationById(db, orgId);

		// 1. Try user-scoped tokens from org owners/admins.
		if (!resolvedToken && org) {
			const owners = await getMembersByOrganization(db, orgId, {
				role: "owner",
				status: "active",
				limit: 3,
			});
			const admins =
				owners.length === 0
					? await getMembersByOrganization(db, orgId, {
							role: "admin",
							status: "active",
							limit: 3,
						})
					: [];
			for (const member of [...owners, ...admins]) {
				try {
					const userResult = await fetchConnectionToken(
						descopeClient,
						connectionId,
						member.descopeUserId,
					);
					if (userResult?.accessToken) {
						resolvedToken = userResult.accessToken;
						break;
					}
				} catch {
					// Non-fatal — try next member
				}
			}
		}

		// 2. Fallback: Descope Token Vault (tenant-scoped)
		if (!resolvedToken && org?.descopeTenantId) {
			const tenantResult = await fetchTenantConnectionToken(
				descopeClient,
				connectionId,
				org.descopeTenantId,
			);
			if (tenantResult?.accessToken) {
				resolvedToken = tenantResult.accessToken;
			}
		}
	}

	if (!resolvedToken) return undefined;

	// M2M servers store a raw `client_id:client_secret`; exchange it for a fresh
	// short-lived Bearer before templating so re-scans never use a stale token.
	if (app.scanClientCredentialsTokenUrl) {
		const bearer = await exchangeScanClientCredentials(
			resolvedToken,
			app.scanClientCredentialsTokenUrl,
		);
		if (!bearer) {
			console.warn(
				`[MCP Scan] client_credentials exchange yielded no token for ${app.name} (${app.scanConnectionId})`,
			);
			return undefined;
		}
		resolvedToken = bearer;
	}

	return { [header]: template.replace("{token}", resolvedToken) };
}

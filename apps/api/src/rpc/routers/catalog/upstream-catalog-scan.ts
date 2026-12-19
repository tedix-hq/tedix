import type { FirstPartyRelease } from "@tedix/db/queries/catalog/catalog-mcp-auth";
import { verifyFirstPartyToolRelease } from "../../../services/first-party-tool-release";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { propagateTools } from "@tedix/db/queries/catalog/fork-propagation";
import { publishMcpCatalogInventoryEvents } from "../../../lib/mcp-subscriptions";
import {
	resolveDriftReport,
	saveDriftReport,
} from "@tedix/db/queries/catalog/drift-reports";
import {
	createCatalogScanFetch,
	externalCatalogScanHeaders,
	resolveCatalogBuilderSite,
} from "../../../lib/catalog-internal-scan";
import {
	syncCatalogMcpPrompts,
	syncCatalogMcpResourceTemplates,
	syncCatalogMcpResources,
} from "@tedix/db/queries/catalog/catalog-surface-sync";
import { syncCatalogMcpTools } from "@tedix/db/queries/catalog/catalog-tool-sync";
import { syncCatalogMcpSkills } from "@tedix/db/queries/catalog/mcp-skills";
import { toJsonRecord } from "@tedix/db/utils/json";
import { updateCatalogAppHealthMetrics } from "@tedix/db/queries/catalog/catalog-health-apps";
import { CatalogAppRecord } from "./policy-quality";
import { readMcpToolSignInRequired } from "../../../lib/mcp-tool-sign-in";
import {
	classifySuccessfulMcpScan,
	isScanListAuthoritative,
} from "../../../workflows/mcp-scan-diagnostics";

export const PROPAGATION_MUTATING_ACTIONS = new Set([
	"created",
	"updated_schema",
	"updated_description",
	"updated_metadata",
]);

/** Distinct fork app ids actually mutated by a (non-dry-run) propagation. */

export /** Distinct fork app ids actually mutated by a (non-dry-run) propagation. */
function propagationChangedAppIds(
	result: Awaited<ReturnType<typeof propagateTools>>,
): string[] {
	if (result.dryRun) return [];
	return [
		...new Set(
			result.results
				.filter((item) => PROPAGATION_MUTATING_ACTIONS.has(item.action))
				.map((item) => item.targetAppId),
		),
	];
}

/**
 * Propagate tools from a base app to explicit custom forks.
 * POST /catalog/propagate-tools
 *
 * NOTE: Do not target tenant/project proxy apps. Proxies keep zero app_tools rows
 * and inherit through aggregateApps.
 */

export async function resolveCatalogScanHeaders(
	context: BaseContext,
	catalogApp: CatalogAppRecord,
): Promise<Record<string, string> | undefined> {
	const { db } = context;
	let lookupFailure: ConnectionTokenLookupError | undefined;
	if (catalogApp.scanConnectionId && catalogApp.scanOrganizationId) {
		const connectionId = catalogApp.scanConnectionId;
		const header = catalogApp.scanConnectionHeader || "Authorization";
		const template = catalogApp.scanConnectionTemplate || "{token}";
		let resolvedToken: string | undefined;
		if (context.env.DESCOPE_MANAGEMENT_KEY) {
			const { getManagementClient } = await import("@tedix/auth/client");
			const { fetchConnectionToken, fetchTenantConnectionToken } =
				await import("@tedix/auth/connections");
			const { getMembersByOrganization } =
				await import("@tedix/db/queries/member-memberships");
			const { getOrganizationById } =
				await import("@tedix/db/queries/organizations/records");
			const descopeClient = getManagementClient({
				DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
				DESCOPE_MANAGEMENT_KEY: context.env.DESCOPE_MANAGEMENT_KEY,
				DESCOPE_BASE_URL: context.env.DESCOPE_BASE_URL,
			});
			const org = await getOrganizationById(db, catalogApp.scanOrganizationId);
			const owners = await getMembersByOrganization(
				db,
				catalogApp.scanOrganizationId,
				{
					role: "owner",
					status: "active",
					limit: 3,
				},
			);
			const admins =
				owners.length === 0
					? await getMembersByOrganization(db, catalogApp.scanOrganizationId, {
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
				} catch (error) {
					lookupFailure =
						error instanceof ConnectionTokenLookupError
							? error
							: new ConnectionTokenLookupError();
				}
			}
			if (!resolvedToken && org?.descopeTenantId) {
				try {
					const tenantResult = await fetchTenantConnectionToken(
						descopeClient,
						connectionId,
						org.descopeTenantId,
					);
					resolvedToken = tenantResult?.accessToken;
				} catch (error) {
					lookupFailure =
						error instanceof ConnectionTokenLookupError
							? error
							: new ConnectionTokenLookupError();
				}
			}
		}
		if (resolvedToken) {
			const headers = externalCatalogScanHeaders(
				{ [header]: template.replace("{token}", resolvedToken) },
				context.env.PLATFORM_SERVICE_TOKEN,
			);
			if (headers) return headers;
		}
	}
	if (catalogApp.scanAuthHeaders && context.env.SECRETS_MASTER_KEY) {
		try {
			const { decryptCatalogAppSecret } =
				await import("@tedix/db/utils/secrets-encryption");
			const decrypted = await decryptCatalogAppSecret(
				context.env.SECRETS_MASTER_KEY,
				catalogApp.id,
				catalogApp.scanAuthHeaders,
			);
			const headers = externalCatalogScanHeaders(
				JSON.parse(decrypted) as Record<string, string>,
				context.env.PLATFORM_SERVICE_TOKEN,
			);
			if (headers) return headers;
		} catch (error) {
			console.warn(
				`[Catalog] Failed to decrypt scan auth headers for ${catalogApp.slug ?? catalogApp.id}`,
				{ exception: safeExceptionTopology(error) },
			);
		}
	}
	if (lookupFailure)
		throw createError(ErrorCodes.SERVICE_UNAVAILABLE, lookupFailure.message);
	return undefined;
}

export async function scanUpstreamCatalogAppNow(
	context: BaseContext,
	catalogApp: CatalogAppRecord,
	mcpServerUrl: string,
): Promise<{
	addedTools: number;
	changedTools: number;
	removedTools: number;
	signInRequiredToolsDiscovered: number | null;
	resourceCount: number;
	resourceTemplateCount: number;
	promptCount: number;
	healthStatus: string;
	driftReportSaved: boolean;
	firstPartyRelease?: FirstPartyRelease;
}> {
	const { db } = context;
	const { connectMcpServer } = await import("../../../lib/mcp-client-scan");
	const { insertCatalogHealthHistory } =
		await import("@tedix/db/queries/catalog/health-history");
	const { updateCatalogAppScanAuth } =
		await import("@tedix/db/queries/catalog/get-app");
	const fetchFn = createCatalogScanFetch(mcpServerUrl, context.env, () =>
		resolveCatalogBuilderSite(db, {
			catalogAppId: catalogApp.id,
			organizationId: catalogApp.scanOrganizationId,
		}),
	);
	const headers = fetchFn
		? undefined
		: await resolveCatalogScanHeaders(context, catalogApp);
	const result = await connectMcpServer(mcpServerUrl, {
		timeout: 30000,
		headers,
		fetchFn,
	});
	const now = new Date().toISOString();
	const serverInfo = result.serverInfo;
	const diagnostics =
		result.success && serverInfo
			? classifySuccessfulMcpScan({
					partialAuth: result.partialAuth,
					listsTruncated: serverInfo.listsTruncated,
					connectTimeMs: result.connectTimeMs,
					methodErrors: serverInfo.methodErrors,
					toolCount: serverInfo.tools.length,
					resourceCount: serverInfo.resources.length,
					resourceTemplateCount: serverInfo.resourceTemplates.length,
					promptCount: serverInfo.prompts.length,
					skillCount: serverInfo.skills.length,
				})
			: null;
	const healthStatus = result.success
		? (diagnostics?.status ?? "degraded")
		: result.requiresAuth
			? "requires_auth"
			: "unhealthy";
	const listIsAuthoritative = (
		list: "tools" | "resources" | "resourceTemplates" | "prompts",
	) =>
		result.success &&
		isScanListAuthoritative(healthStatus, list, serverInfo?.listsTruncated);
	const toolSync =
		serverInfo?.tools !== undefined && listIsAuthoritative("tools")
			? await syncCatalogMcpTools(db, catalogApp.id, serverInfo.tools)
			: {
					added: 0,
					updated: 0,
					removed: 0,
					drifts: [],
				};
	if (serverInfo) {
		const resourceSync = listIsAuthoritative("resources")
			? await syncCatalogMcpResources(
					db,
					catalogApp.id,
					serverInfo.resources?.map((resource) => ({
						...resource,
						_meta:
							resource._meta === undefined
								? undefined
								: toJsonRecord(resource._meta),
					})) ?? [],
				)
			: { added: 0, updated: 0, removed: 0 };
		const templateSync = listIsAuthoritative("resourceTemplates")
			? await syncCatalogMcpResourceTemplates(
					db,
					catalogApp.id,
					serverInfo.resourceTemplates?.map((template) => ({
						...template,
						_meta:
							template._meta === undefined
								? undefined
								: toJsonRecord(template._meta),
					})) ?? [],
				)
			: { added: 0, updated: 0, removed: 0 };
		const promptSync = listIsAuthoritative("prompts")
			? await syncCatalogMcpPrompts(db, catalogApp.id, serverInfo.prompts ?? [])
			: { added: 0, updated: 0, removed: 0 };
		// SEP-2640 permits an empty or partial skills/list independently of
		// cursor exhaustion. Upsert observed entries only; omission never removes.
		await syncCatalogMcpSkills(
			db,
			catalogApp.id,
			serverInfo.skills.map((skill) => ({
				skillUri: skill.uri,
				frontmatter: toJsonRecord(skill.frontmatter),
				resources: skill.resources,
			})),
		);
		context.waitUntil?.(
			publishMcpCatalogInventoryEvents({
				db,
				env: context.env,
				catalogAppId: catalogApp.id,
				resourceListChanged:
					resourceSync.added > 0 ||
					resourceSync.updated > 0 ||
					resourceSync.removed > 0 ||
					templateSync.added > 0 ||
					templateSync.updated > 0 ||
					templateSync.removed > 0,
				promptListChanged:
					promptSync.added > 0 ||
					promptSync.updated > 0 ||
					promptSync.removed > 0,
			}),
		);
	}
	const driftReportSaved = toolSync.drifts.length > 0;
	if (driftReportSaved) {
		const parts: string[] = [];
		if (toolSync.added) parts.push(`${toolSync.added} added`);
		if (toolSync.removed) parts.push(`${toolSync.removed} removed`);
		if (toolSync.updated) parts.push(`${toolSync.updated} changed`);
		await saveDriftReport(db, {
			catalogAppId: catalogApp.id,
			catalogAppName: catalogApp.name,
			addedTools: toolSync.added,
			removedTools: toolSync.removed,
			changedTools: toolSync.updated,
			drifts: toolSync.drifts,
			summary: `Drift detected for ${catalogApp.name}: ${parts.join(", ")}`,
		});
	} else if (listIsAuthoritative("tools")) {
		await resolveDriftReport(db, catalogApp.id);
	}
	await updateCatalogAppHealthMetrics(db, catalogApp.id, {
		checkedAt: now,
		status: healthStatus as
			| "healthy"
			| "degraded"
			| "requires_auth"
			| "unhealthy",
		connectTimeMs: result.connectTimeMs,
		totalTimeMs: result.totalTimeMs,
		transportUsed: result.transport,
		serverVersion: serverInfo?.version,
		toolCount: listIsAuthoritative("tools")
			? serverInfo?.tools.length
			: undefined,
		resourceCount: listIsAuthoritative("resources")
			? serverInfo?.resources.length
			: undefined,
		promptCount: listIsAuthoritative("prompts")
			? serverInfo?.prompts.length
			: undefined,
		capabilities: serverInfo?.capabilities as
			| Record<string, unknown>
			| undefined,
		instructions: serverInfo?.instructions,
		errorMessage: result.error,
		authState: result.requiresAuth ? "required" : "none",
	});
	await insertCatalogHealthHistory(db, {
		catalogAppId: catalogApp.id,
		checkedAt: now,
		status: healthStatus as
			| "healthy"
			| "degraded"
			| "requires_auth"
			| "unhealthy",
		connectTimeMs: result.connectTimeMs,
		totalTimeMs: result.totalTimeMs,
		transportUsed: result.transport,
		serverVersion: serverInfo?.version ?? null,
		toolCount: listIsAuthoritative("tools")
			? (serverInfo?.tools.length ?? null)
			: null,
		resourceCount: listIsAuthoritative("resources")
			? (serverInfo?.resources.length ?? null)
			: null,
		promptCount: listIsAuthoritative("prompts")
			? (serverInfo?.prompts.length ?? null)
			: null,
		errorMessage: result.error ?? null,
		authState: result.requiresAuth ? "required" : "none",
	});
	if (
		headers &&
		catalogApp.scanConnectionId &&
		context.env.SECRETS_MASTER_KEY
	) {
		try {
			const { encryptCatalogAppSecret } =
				await import("@tedix/db/utils/secrets-encryption");
			const encrypted = await encryptCatalogAppSecret(
				context.env.SECRETS_MASTER_KEY,
				catalogApp.id,
				JSON.stringify(headers),
			);
			await updateCatalogAppScanAuth(db, catalogApp.id, encrypted);
		} catch {
			// Snapshot refresh is best-effort.
		}
	}
	return {
		addedTools: toolSync.added,
		changedTools: toolSync.updated,
		removedTools: toolSync.removed,
		signInRequiredToolsDiscovered:
			serverInfo && listIsAuthoritative("tools")
				? serverInfo.tools.filter(
						(tool) => readMcpToolSignInRequired(tool._meta) === true,
					).length
				: null,
		resourceCount: serverInfo?.resources.length ?? 0,
		resourceTemplateCount: serverInfo?.resourceTemplates.length ?? 0,
		promptCount: serverInfo?.prompts.length ?? 0,
		healthStatus,
		driftReportSaved,
		firstPartyRelease:
			fetchFn && listIsAuthoritative("tools")
				? await verifyFirstPartyToolRelease(mcpServerUrl, context.env)
				: undefined,
	};
}

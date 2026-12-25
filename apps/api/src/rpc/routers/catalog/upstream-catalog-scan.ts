import type { FirstPartyRelease } from "@tedix/db/queries/catalog/catalog-mcp-auth";
import { verifyFirstPartyToolRelease } from "../../../services/first-party-tool-release";
import type { BaseContext } from "../../orpc";
import { publishMcpCatalogInventoryEvents } from "../../../lib/mcp-subscription-events";
import {
	resolveDriftReport,
	saveDriftReport,
} from "@tedix/db/queries/catalog/drift-reports";
import {
	createCatalogScanFetch,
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
import type { CatalogAppRecord } from "./policy-quality";
import { readMcpToolSignInRequired } from "../../../lib/mcp-tool-sign-in";
import {
	classifySuccessfulMcpScan,
	isScanListAuthoritative,
} from "../../../workflows/mcp-scan-diagnostics";
import { resolveCatalogScanHeaders } from "./upstream-catalog-scan-helpers";

export {
	PROPAGATION_MUTATING_ACTIONS,
	propagationChangedAppIds,
	resolveCatalogScanHeaders,
} from "./upstream-catalog-scan-helpers";

export async function scanUpstreamCatalogAppNow(
	context: BaseContext,
	catalogApp: CatalogAppRecord,
	mcpServerUrl: string,
	baseOrganizationId: string | null | undefined,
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
			organizationId: baseOrganizationId ?? catalogApp.scanOrganizationId,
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

import { implement } from "@orpc/server";
import { mcpHealthContract } from "@tedix/api-contract/contracts/mcp-health";
import { catalogMcpIsSignInFree } from "@tedix/api-contract/schemas/mcp-health";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { readAppMcpConfig } from "@tedix/db/queries/catalog/app-mcp-config";
import { getCatalogMcpSignIn } from "@tedix/db/queries/catalog/get-app";
import { buildMcpHost, buildMcpUrl } from "../../lib/mcp-client";
import { AUTHZ } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	withFleetAuthority,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	assertCanProbeApp,
	isCodeModeApp,
	resolveHealthProbeApp,
	resolveProbeAuth,
} from "./mcp-health-auth";
import {
	checkedProbeResult,
	credentialLookupUnavailableResult,
} from "./mcp-health-diagnostics";
import { runHealthChecks } from "./mcp-health-probe";

const mcpHealthOs = implement(mcpHealthContract).$context<BaseContext>();
const authed = mcpHealthOs.use(withAuth).use(withFleetAuthority);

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
			includeTools,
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
		let inventoryPrefix: string | undefined;
		if (includeTools) {
			// A protocol probe can use privileged service credentials. Return
			// names/descriptions only for the caller's installed, authless source.
			const config = app && readAppMcpConfig(app);
			const source = asRecord(config?.aggregateApps?.[0]);
			const prefix = source?.prefix ?? source?.slug;
			if (
				typeof prefix !== "string" ||
				!prefix ||
				!app?.sourceAppId ||
				!app.catalogAppId ||
				app.organizationId !== context.organizationId ||
				app.slug !== appSlug ||
				config?.aggregateApps?.length !== 1 ||
				source?.appId !== app.sourceAppId ||
				source.connectionProviderId ||
				config.connectionProviderId ||
				config.tenantMcpEndpointRequired ||
				config.tenantMcpBinding ||
				isCodeModeApp(app) ||
				authStrategy !== "auto" ||
				connectionId ||
				tediId ||
				!catalogMcpIsSignInFree(
					await getCatalogMcpSignIn(context.db, app.catalogAppId),
				)
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Live inventory is available only for installed catalog apps that need no provider sign-in",
				);
			}
			inventoryPrefix = `${prefix}__`;
		}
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
				inventoryPrefix,
			},
			mcpService,
			authHeaders,
		);
		const totalDurationMs = Date.now() - overallStart;
		return checkedProbeResult(appSlug, mcpHost, checks, totalDurationMs);
	}),
});

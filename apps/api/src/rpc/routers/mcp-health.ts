import { implement } from "@orpc/server";
import { mcpHealthContract } from "@tedix/api-contract/contracts/mcp-health";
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
		return checkedProbeResult(appSlug, mcpHost, checks, totalDurationMs);
	}),
});

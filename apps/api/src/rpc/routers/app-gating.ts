/**
 * oRPC App Gating Router
 * Eligibility checking endpoints for apps and tools.
 *
 * REST Endpoints:
 * GET /app-gating/eligibility/{appId}       - Check single app eligibility
 * GET /app-gating/installed                  - Batch check all installed apps
 * GET /app-gating/runtime-tools/{tediId}     - Get eligible tools for tedi
 * GET /app-gating/install-check/{appId}      - Install-time eligibility check
 */

import { implement } from "@orpc/server";
import { appGatingContract } from "@tedix/api-contract/contracts/app-gating";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	checkAppEligibilityById,
	checkInstallEligibility,
} from "../../lib/app-gating-by-id";
import { getEligibilityBadge } from "../../lib/app-gating-evaluation";
import { checkInstalledAppsEligibility } from "../../lib/app-gating-installed-apps";
import { getRuntimeTools } from "../../lib/app-gating-runtime-tools";
import { withOrg } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";

const gatingOs = implement(appGatingContract).$context<BaseContext>();
const authedOs = gatingOs.use(withAuth);
const readOs = authedOs.use(AUTHZ.appsRead);

// =============================================================================
// HELPERS
// =============================================================================

function getDescopeGatingEnv(context: BaseContext) {
	return {
		DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_KEY: context.env.DESCOPE_MANAGEMENT_KEY,
		DESCOPE_BASE_URL: context.env.DESCOPE_BASE_URL,
	};
}

// =============================================================================
// PROCEDURES
// =============================================================================

const eligibility = readOs.eligibility
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const result = await checkAppEligibilityById(
			context.db,
			input.appId,
			orgId,
			getDescopeGatingEnv(context),
			context.user?.sub,
		);
		return {
			...result,
			badge: getEligibilityBadge(result),
		};
	});

const installedEligibility = readOs.installedEligibility
	.use(withOrg)
	.handler(async ({ context }) => {
		const orgId = context.organizationId;
		const results = await checkInstalledAppsEligibility(
			context.db,
			orgId,
			getDescopeGatingEnv(context),
			context.user?.sub,
		);
		return results.map((r) => ({
			...r,
			badge: getEligibilityBadge(r.result),
		}));
	});

const runtimeToolsProc = readOs.runtimeTools
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		// Resolve identity only through the caller's organization boundary.
		const tedi = await getTediByIdForOrganization(
			context.db,
			input.tediId,
			orgId,
		);
		if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		return getRuntimeTools(
			context.db,
			input.tediId,
			orgId,
			getDescopeGatingEnv(context),
			tedi.descopeUserId ?? undefined,
		);
	});

const installCheck = readOs.installCheck
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const result = await checkInstallEligibility(
			context.db,
			input.appId,
			orgId,
			getDescopeGatingEnv(context),
			context.user?.sub,
		);
		return {
			...result,
			badge: getEligibilityBadge(result),
		};
	});

// =============================================================================
// ROUTER EXPORT
// =============================================================================

export const appGatingContractRouter = gatingOs.router({
	eligibility,
	installedEligibility,
	runtimeTools: runtimeToolsProc,
	installCheck,
});

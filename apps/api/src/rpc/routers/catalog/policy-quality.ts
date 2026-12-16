import {
	base,
	type BaseContext,
	requireFleetAuthority,
	withFleetAuthority,
} from "../../orpc";
import {
	isLocalDemoProject,
	LOCAL_DEMO_ISSUER,
	LOCAL_DEMO_USER_ID,
} from "@tedix/auth/local-demo";
import { withAuth } from "../../orpc-forwarded-identity";
import type {
	InstallTenantMcpAppInput,
	InstallTenantMcpAppOutput,
} from "@tedix/api-contract/schemas/catalog-install";
import type { ReconcileCatalogAppStage } from "@tedix/api-contract/schemas/catalog-app-lifecycle";
import { catalogContract } from "@tedix/api-contract/contracts/catalog";
import { tenantCatalogContract } from "@tedix/api-contract/contracts/tenant-catalog";
import type { getCatalogAppById } from "@tedix/db/queries/catalog/get-app";
import {
	getCatalogBaseApp as getCatalogBaseAppRecord,
	listBaseAppsForCatalogApps as listBaseAppRecordsForCatalogApps,
} from "@tedix/db/queries/apps";
import { implement } from "@orpc/server";

export // =============================================================================
// CONTRACT IMPLEMENTER
// =============================================================================

/**
 * Create the contract implementer with base context
 * This router uses withAuth middleware for all procedures
 */
const catalogOs = implement(catalogContract)
	.$context<BaseContext>()
	.use(withAuth);

export const fleetCatalogOs = catalogOs.use(withFleetAuthority);

export function isLocalCatalogOwner({ env, user }: BaseContext): boolean {
	const localDemoEnabled = (
		env as CloudflareEnv & { TEDIX_LOCAL_DEMO_ENABLED?: string }
	).TEDIX_LOCAL_DEMO_ENABLED;
	return (
		env.ENVIRONMENT === "development" &&
		localDemoEnabled === "true" &&
		isLocalDemoProject(env.DESCOPE_PROJECT_ID) &&
		user?.iss === LOCAL_DEMO_ISSUER &&
		user.sub === LOCAL_DEMO_USER_ID
	);
}

// The launcher has a bundled catalog in its own database, but no fleet
// authority. Only its authenticated local owner can use these procedures.
export const withBundledCatalog = base.middleware(async ({ context, next }) => {
	if (!isLocalCatalogOwner(context)) requireFleetAuthority(context.env);
	return next({ context });
});

export const browseCatalogOs = catalogOs.use(withBundledCatalog);

export const tenantCatalogOs = implement(tenantCatalogContract)
	.$context<BaseContext>()
	.use(withAuth);

// Alias for consistency

export type CatalogAppRecord = NonNullable<
	Awaited<ReturnType<typeof getCatalogAppById>>
>;

export type BaseAppSummary = {
	id: string;
	slug: string;
	name: string;
	organizationId: string;
	metadata: unknown;
};

export type TenantMcpInstallInput = InstallTenantMcpAppInput & {
	connectionProviderId?: string;
	connectionScope?: "tenant" | "user" | "hybrid";
	connectionScopes?: string[];
	forwardedQueryParams?: Record<string, string>;
};

export type TenantMcpInstallResult = InstallTenantMcpAppOutput;

export async function getCatalogBaseApp(
	db: BaseContext["db"],
	catalogAppId: string,
	baseAppId?: string,
): Promise<BaseAppSummary | null> {
	return getCatalogBaseAppRecord(db, {
		catalogAppId,
		baseAppId,
	});
}

export function pushReconcileStage(
	stages: ReconcileCatalogAppStage[],
	stage: ReconcileCatalogAppStage["stage"],
	status: ReconcileCatalogAppStage["status"],
	summary: string,
	data?: ReconcileCatalogAppStage["data"],
) {
	stages.push({
		stage,
		status,
		summary,
		...(data
			? {
					data,
				}
			: {}),
	});
}

export async function listBaseAppsForCatalogApps(
	db: BaseContext["db"],
	appIds: string[],
): Promise<
	(BaseAppSummary & {
		catalogAppId: string | null;
	})[]
> {
	return listBaseAppRecordsForCatalogApps(db, appIds);
}

// =============================================================================
// PROCEDURE IMPLEMENTATIONS
// =============================================================================

/**
 * List catalog apps with filtering and pagination
 * GET /catalog/apps
 */

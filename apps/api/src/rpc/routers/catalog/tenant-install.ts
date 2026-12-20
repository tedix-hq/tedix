import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { getCatalogAppById } from "@tedix/db/queries/catalog/get-app";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { getAppById } from "@tedix/db/queries/app-records";
import { installFromCatalog } from "@tedix/db/queries/catalog/install";
import { InstallTenantMcpAppInputSchema } from "@tedix/api-contract/schemas/catalog-install";
import {
	browseCatalogOs,
	tenantCatalogOs,
	getCatalogBaseApp,
} from "./policy-quality";
import { calculateCatalogInstallability } from "./catalog-installability";
import { installTenantMcpAppFromCatalog } from "./catalog-install";
import { installTenantMcpAppsFromCatalog } from "./catalog-batch-install";
import { uninstallTenantMcpAppFromAggregator } from "./catalog-uninstall";
import { verifyTenantMcpBinding } from "./tenant-mcp-binding";

export { setScanConnectionCatalog, triggerScanCatalog } from "./catalog-scan";

/**
 * Install a catalog app as a personalized org-owned zero-tool proxy app.
 * POST /catalog/apps/:catalogAppId/install
 */
export const installFromCatalogProcedure = browseCatalogOs.installFromCatalog
	.use(AUTHZ.appsCreate)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			catalogAppId,
			slug,
			name,
			description,
			visibility,
			tenantMcpEndpoint,
			connectionProviderId,
			connectionScope,
			connectionScopes,
		} = input;
		if (!context.organizationId) {
			throw baseErrorConstructors.FORBIDDEN({
				message: "Organization context required to install a catalog app",
			});
		}
		const catalogApp = await getCatalogAppById(db, catalogAppId);
		if (!catalogApp) {
			throw createError(ErrorCodes.NOT_FOUND, "Catalog app not found");
		}
		const baseApp = await getCatalogBaseApp(db, catalogApp.id);
		const installability = calculateCatalogInstallability(catalogApp, baseApp);
		if (!installability.installable) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Catalog app "${catalogApp.name}" is not installable: ${installability.reason}`,
			);
		}
		// An installed app is only usable once it is in the org's unified
		// gateway, so attach it there whenever the org has one.
		const gateway = (
			await getOrganizationAggregatorGateways(db, [context.organizationId])
		).get(context.organizationId);
		if (gateway) {
			const tenantInput = InstallTenantMcpAppInputSchema.safeParse({
				catalogAppId,
				targetAggregatorSlug: gateway.slug,
				slug,
				name,
				description,
				visibility,
				tenantMcpEndpoint,
				connectionProviderId,
				connectionScope,
				connectionScopes,
				dryRun: false,
			});
			if (!tenantInput.success) {
				const issue = tenantInput.error.issues[0];
				const path = issue?.path.join(".");
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Invalid install request${path ? ` at ${path}` : ""}: ${issue?.message ?? "does not match the install schema"}`,
				);
			}
			const installed = await installTenantMcpAppFromCatalog(
				context,
				tenantInput.data,
			);
			const proxyApp = installed.proxyApp.id
				? await getAppById(db, installed.proxyApp.id)
				: null;
			if (!proxyApp) {
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "Failed to create app from catalog entry",
				});
			}
			console.log(
				`[Catalog] ${installed.summary} (catalog ${installed.catalogApp.id})`,
			);
			return {
				app: installedAppSummary(proxyApp),
				catalogAppId: installed.catalogApp.id,
				catalogAppName: installed.catalogApp.name,
			};
		}
		const tenantMcpBinding = baseApp
			? await verifyTenantMcpBinding(
					context,
					baseApp,
					context.organizationId,
					tenantMcpEndpoint,
					connectionProviderId,
				)
			: undefined;
		const result = await installFromCatalog(db, {
			catalogAppId,
			organizationId: context.organizationId,
			slug,
			name,
			description,
			visibility,
			tenantMcpBinding,
			connectionProviderId,
			connectionScope,
			connectionScopes,
		});
		const app = result.app;
		if (!app) {
			throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
				message: "Failed to create app from catalog entry",
			});
		}
		console.log(
			`[Catalog] Installed proxy app ${app.id} (${app.slug}) from catalog ${result.catalogAppId} via base app ${result.sourceAppSlug} (${result.sourceAppId})`,
		);
		return {
			app: installedAppSummary(app),
			catalogAppId: result.catalogAppId,
			catalogAppName: result.catalogAppName,
		};
	});

function installedAppSummary(
	app: NonNullable<Awaited<ReturnType<typeof getAppById>>>,
) {
	return {
		id: app.id,
		organizationId: app.organizationId,
		name: app.name,
		slug: app.slug,
		description: app.description ?? null,
		logoUrl: app.logoUrl ?? null,
		visibility: app.visibility ?? null,
		discoveryStatus: app.discoveryStatus ?? null,
		createdAt: app.createdAt ?? null,
		updatedAt: app.updatedAt ?? null,
	};
}

export const installTenantMcpAppProcedure = tenantCatalogOs.installTenantMcpApp
	.use(withAuthorization(["apps:create", "apps:update"], "apps:write"))
	.handler(async ({ input, context }) => {
		return installTenantMcpAppFromCatalog(context, input);
	});

export const installTenantMcpAppsProcedure =
	tenantCatalogOs.installTenantMcpApps
		.use(withAuthorization(["apps:create", "apps:update"], "apps:write"))
		.handler(async ({ input, context }) => {
			return installTenantMcpAppsFromCatalog(context, input);
		});

export const uninstallTenantMcpAppProcedure =
	tenantCatalogOs.uninstallTenantMcpApp
		.use(AUTHZ.appsWrite)
		.handler(async ({ input, context }) => {
			return uninstallTenantMcpAppFromAggregator(context, input);
		});

import { loadAllDescopeMcpServers } from "@tedix/auth/aih-mcp-server";
import { deleteAllAppRelations } from "@tedix/auth/fga-app-access";
import { deleteApp, getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppsByOrganization } from "@tedix/db/queries/apps";
import { getDescopeManagement } from "../../lib/descope-management";
import { deleteMcpServerRegistration } from "../../lib/provider-facts-cache";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export async function deleteOrganizationAppsForRetirement(
	{ db, env }: Pick<BaseContext, "db" | "env">,
	organizationId: string,
): Promise<number> {
	// FGA cleanup: delete every app's relation rows in Descope FGA before D1
	// retirement. FGA isn't tenant-scoped, so a tenant retirement leaves grants
	// pointing at dead UUIDs — they pollute the FGA cache and confuse audit
	// queries. Non-blocking; D1 retirement proceeds even if FGA cleanup fails.
	const orgApps = await getAppsByOrganization(db, organizationId);
	const appIds = orgApps.map((app) => app.id);
	if (appIds.length > 0) {
		const mgmt = getDescopeManagement(env);
		if (mgmt) {
			try {
				await deleteAllAppRelations(mgmt, appIds);
			} catch (error) {
				console.warn(
					"[Organizations] Failed to clean FGA relations on retirement (non-blocking)",
					{ exception: safeExceptionTopology(error) },
				);
			}
		}
	}

	// Keep the provider reference in D1 until deletion succeeds, so a failed
	// registration or row deletion can be retried by the same retirement call.
	for (const app of orgApps) {
		const resourceId = getAppMetadataJson(app)?.mcpConfig?.descopeResourceId;
		if (typeof resourceId === "string" && resourceId) {
			try {
				await deleteMcpServerRegistration(env, resourceId);
			} catch (error) {
				// A previous call may have deleted the provider entry before its
				// D1 write failed. Proceed only on a fresh, confirmed absence.
				const servers = await loadAllDescopeMcpServers(env);
				if (servers.some((server) => server.id === resourceId)) throw error;
			}
		}
		if (!(await deleteApp(db, app.id))) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to delete app",
			);
		}
	}

	return appIds.length;
}

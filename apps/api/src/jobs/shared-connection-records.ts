import { coreDb } from "@tedix/db/core-store/scope";
import { listOrganizationsWithoutSharedConnections } from "@tedix/db/queries/shared-connection-records";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { createContext } from "../rpc/context";
import { readConnectionsOverview } from "../rpc/routers/connections/read-connections-overview";

/** Each check asks the sign-in provider about every app, so spread them out. */
const ORGANIZATIONS_PER_RUN = 10;

/**
 * Check organizations whose connected shared accounts were never recorded.
 * The full check saves the record; connects and disconnects then keep it.
 */
export async function recordSharedConnections(env: CloudflareEnv) {
	try {
		const organizationIds = await listOrganizationsWithoutSharedConnections(
			coreDb(env),
			ORGANIZATIONS_PER_RUN,
		);
		for (const organizationId of organizationIds) {
			const context = createContext(
				new Request("https://api.internal/shared-connection-records"),
				env,
			);
			context.organizationId = organizationId;
			context.authType = "service-binding";
			await readConnectionsOverview(context, {
				scope: "organization",
				status: "all",
				q: "",
				limit: 1,
				offset: 0,
			});
		}
	} catch (error) {
		console.error("[connections] Shared account check stopped", {
			exception: safeExceptionTopology(error),
		});
	}
}

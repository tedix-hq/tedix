import { createDbSession } from "@tedix/db/client";
import {
	delegateOrganizationStorageFenceChecks,
	withOrganizationStorageWrite,
} from "@tedix/db/queries/deletion-inventory/storage-fence";
import type { OrganizationStorageSource } from "@tedix/db/schema/deletion-inventory";

/**
 * Admits an organization storage write on platform D1's fence. The API holds
 * the fence check shared across isolates, so a cold runtime isolate asks it
 * instead of waiting on the D1 primary; it reads the primary only if the API
 * is unreachable.
 */
export function organizationStorageWrite<T>(
	env: Pick<Cloudflare.Env, "DB" | "API_SERVICE">,
	organizationId: string,
	source: OrganizationStorageSource,
	write: () => Promise<T>,
) {
	const ledger = createDbSession(env.DB, null, "first-primary").db;
	const api = env.API_SERVICE as unknown as
		| {
				organizationStorageWriteDeadline(
					organizationId: string,
				): Promise<number>;
		  }
		| undefined;
	if (api)
		delegateOrganizationStorageFenceChecks(ledger, (id) =>
			api.organizationStorageWriteDeadline(id),
		);
	return withOrganizationStorageWrite(ledger, organizationId, source, write);
}

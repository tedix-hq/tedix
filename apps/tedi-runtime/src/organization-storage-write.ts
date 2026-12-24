import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { withDeletionLedger } from "@tedix/db/core-store/deletion-ledger";
import {
	delegateOrganizationStorageFenceChecks,
	withOrganizationStorageWrite,
} from "@tedix/db/queries/deletion-inventory/storage-fence";
import type { OrganizationStorageSource } from "@tedix/db/schema/deletion-inventory";

/**
 * Admits an organization storage write on the deletion ledger's fence. The
 * API holds the fence check shared across isolates, so a cold runtime isolate
 * asks it instead of waiting on the ledger primary; it reads the primary only
 * if the API is unreachable.
 */
export function organizationStorageWrite<T>(
	env: Pick<Cloudflare.Env, "API_SERVICE"> & CoreStoreEnv,
	organizationId: string,
	source: OrganizationStorageSource,
	write: () => Promise<T>,
) {
	return withDeletionLedger(env, (ledger) => {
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
	});
}

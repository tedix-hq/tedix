import {
	listProviderConnections,
	saveProviderConnectionCheck,
} from "@tedix/db/queries/provider-connection-checks";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { DbClient } from "@tedix/db/client";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/**
 * Keep the result of a test someone ran where the scheduled check keeps its
 * own. Read the connection before the test, so a key replaced meanwhile
 * doesn't get the old key's result.
 */
export async function providerTestRecorder(
	db: DbClient,
	organizationId: string,
	providerId: string | null,
	/** Whether the test used the settings this provider has saved. */
	usesSaved: (provider: RunnerProvider) => boolean,
) {
	const connection = providerId
		? (await listProviderConnections(db, organizationId)).find(
				(candidate) => candidate.providerId === providerId,
			)
		: undefined;
	if (!connection || !usesSaved(connection.provider)) return async () => {};
	return async (ok: boolean) => {
		try {
			await saveProviderConnectionCheck(db, connection, {
				checkedAt: new Date().toISOString(),
				ok,
			});
		} catch (error) {
			// The person still gets the answer to the test.
			console.error(
				JSON.stringify({
					event: "provider_connection_check.save_failed",
					organizationId,
					exception: safeExceptionTopology(error),
				}),
			);
		}
	};
}

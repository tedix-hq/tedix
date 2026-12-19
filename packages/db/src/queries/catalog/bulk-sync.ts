import type { SyncCatalogAppInput, SyncCatalogAppOptions } from "./sync-input";
import type { DbClient as Database } from "../../client";
import { syncCatalogAppFromStore } from "./upsert-sync";

/**
 * Sync each app independently and collect failures without stopping the batch.
 */
export async function bulkSyncCatalogAppsFromStore(
	db: Database,
	apps: SyncCatalogAppInput[],
	options: SyncCatalogAppOptions = {},
): Promise<{ inserted: number; updated: number; errors: string[] }> {
	let inserted = 0;
	let updated = 0;
	const errors: string[] = [];

	for (const app of apps) {
		try {
			const result = await syncCatalogAppFromStore(db, app, options);
			if (!result) {
				continue;
			}
			if (result.created) {
				inserted++;
			} else {
				updated++;
			}
		} catch (error) {
			// Drizzle wraps the useful D1 failure in cause; retain that diagnostic.
			let cause = error;
			const seen = new Set<unknown>();
			while (cause instanceof Error && cause.cause && !seen.has(cause.cause)) {
				seen.add(cause);
				cause = cause.cause;
			}
			const msg = cause instanceof Error ? cause.message : String(cause);
			errors.push(`Failed to sync ${app.name} (${app.sourceAppId}): ${msg}`);
		}
	}

	return { inserted, updated, errors };
}

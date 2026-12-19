import type { WorkflowStep } from "cloudflare:workers";
import type { DbClient } from "@tedix/db/client";
import {
	disableOrphanedCatalogApps,
	markStaleFeedStoreListingsAsRemoved,
	markStoreListingsAsRemoved,
} from "@tedix/db/queries/catalog/sync-logs";
import { refreshCatalogShadowedVariantChunk } from "@tedix/db/queries/catalog/vendor-shadow-refresh";
import type { Source } from "@tedix/db/schema/catalog";
import { safeErrorMetadata } from "../lib/safe-log-metadata";
import type { CatalogSyncWorkflowParams } from "./catalog-sync-types";

export async function reconcileCatalogRemovals(
	db: DbClient,
	step: WorkflowStep,
	sourceAppIds: Map<Source, string[]>,
	{
		searchOnly,
		source: liveSource,
		snapshotProvenanceKey,
	}: CatalogSyncWorkflowParams,
) {
	let totalListingsRemoved = 0;
	let totalAppsDisabled = 0;

	for (const [source, ids] of sourceAppIds) {
		if (ids.length > 0) {
			const { listingsRemoved } = await step.do(
				`detect-removals-${source}`,
				{
					retries: { limit: 2, delay: "2 seconds" },
					timeout: "2 minutes",
				},
				async () => {
					const removed =
						liveSource === "snapshot"
							? await markStaleFeedStoreListingsAsRemoved(
									db,
									source,
									snapshotProvenanceKey!,
									ids,
								)
							: await markStoreListingsAsRemoved(db, source, ids);
					return { listingsRemoved: removed };
				},
			);

			totalListingsRemoved += listingsRemoved;
			console.log(
				`[App Catalog Sync] Removed ${listingsRemoved} store listings for ${source}`,
			);
		}
	}

	// Disable orphaned apps (apps with no store listings)
	if (searchOnly || liveSource === "snapshot") {
		console.log(
			"[App Catalog Sync] Skipping orphan-disable pass for snapshot or search-only refresh",
		);
	} else {
		const orphanResult = await step.do(
			"disable-orphaned-apps",
			{
				retries: { limit: 2, delay: "2 seconds" },
				timeout: "1 minute",
			},
			async () => {
				const disabled = await disableOrphanedCatalogApps(db);
				return { appsDisabled: disabled };
			},
		);

		totalAppsDisabled = orphanResult.appsDisabled;
	}
	return { totalListingsRemoved, totalAppsDisabled };
}

export async function refreshCatalogVendorVariants(
	db: DbClient,
	step: WorkflowStep,
) {
	// Recompute which vendor variants the public catalog list hides: sync
	// adds, updates and disables rows, which can move a vendor's canonical
	// card. Non-fatal; scheduled maintenance repeats it as a safety net.
	try {
		// Each pass has its own cursor. Flags need every sibling's current key.
		for (const phase of ["keys", "flags"] as const) {
			let afterId: string | null = "";
			for (let chunkIndex = 0; afterId !== null; chunkIndex++) {
				const cursor: string = afterId;
				const chunk = await step.do(
					`refresh-catalog-vendor-${phase}-${chunkIndex}`,
					{
						retries: { limit: 2, delay: "2 seconds" },
						timeout: "1 minute",
					},
					async () => {
						try {
							return await refreshCatalogShadowedVariantChunk(
								db,
								phase,
								cursor,
							);
						} catch (error) {
							console.warn("[App Catalog Sync] Vendor refresh attempt failed", {
								phase,
								chunkIndex,
								exception: await safeErrorMetadata(error),
							});
							throw error;
						}
					},
				);
				afterId = chunk.nextAfterId;
			}
		}
	} catch (error) {
		console.warn(
			"[App Catalog Sync] Shadowed-variant refresh failed (non-fatal)",
			{ exception: await safeErrorMetadata(error) },
		);
	}
}

import { NonRetryableError } from "cloudflare:workflows";
import { SourceSchema } from "@tedix/api-contract/schemas/catalog";
import {
	CatalogSnapshotManifestSchema,
	CatalogSnapshotPartSchema,
	type CatalogSnapshotItem,
} from "@tedix/api-contract/schemas/catalog-snapshot";
import type { DbClient } from "@tedix/db/client";
import { bulkSyncCatalogAppsFromStore } from "@tedix/db/queries/catalog/bulk-sync";
import { markCatalogListingsSeen } from "@tedix/db/queries/catalog/store-listings";
import type { SyncCatalogAppInput } from "@tedix/db/queries/catalog/sync-input";
import { SNAPSHOT_FEED_MARKER } from "@tedix/db/queries/catalog/sync-logs";
import type { Source } from "@tedix/db/schema/catalog";
import * as z from "zod";
import { captureCatalogSnapshot } from "../lib/catalog-snapshot-capture";
import { normalizeCatalogAssets } from "./catalog-assets";
import {
	SEEN_PART_SIZE,
	feedFingerprintsKey,
	fingerprintListing,
	listingKey,
	packFingerprints,
	pendingFingerprintsKey,
	seenPartKey,
	usableFingerprints,
	type ListingFingerprints,
	type SeenListing,
} from "./catalog-snapshot-fingerprints";
import {
	SNAPSHOT_PART_SIZE,
	locateSnapshotBatch,
	snapshotPartKey,
} from "./catalog-snapshot-parts";
import { runCatalogSyncBatch } from "./catalog-sync-batch";
import { readR2JsonValue } from "./catalog-sync-files";

const snapshotArchiveSchema = z.object({
	inputHash: z.string().optional(),
	manifest: CatalogSnapshotManifestSchema,
	changedCount: z.number().int().nonnegative(),
	sources: z.array(SourceSchema),
	startedAt: z.string(),
});

const seenPartSchema = z
	.array(z.tuple([SourceSchema, z.string().min(1)]))
	.min(1);

async function readSnapshotJson(
	read: () => Promise<unknown>,
): Promise<unknown> {
	try {
		return await read();
	} catch (error) {
		if (error instanceof SyntaxError)
			throw new NonRetryableError("Snapshot archive is malformed");
		throw error;
	}
}

/**
 * Reading a large directory out of the page takes longer than a caller waits
 * for one request, so the capture runs in the Workflow. It compares each
 * listing with the fingerprint from the last finished import, stores only the
 * changed listings as part files and the unchanged ones as a list to mark as
 * seen, and writes a small manifest last.
 */
export async function captureSnapshotArchive(
	env: CloudflareEnv,
	{
		snapshotKey,
		provenanceKey,
		owner,
		feed,
		captureUrl,
		captureExpression,
		browser,
		inputHash,
	}: {
		snapshotKey: string;
		provenanceKey: string;
		owner: string;
		feed: string;
		captureUrl: string;
		captureExpression: string;
		browser: NonNullable<CloudflareEnv["BROWSER"]>;
		inputHash: string | undefined;
	},
) {
	// A little before the first write, in the database's own format.
	const startedAt = new Date(Date.now() - 5 * 60_000)
		.toISOString()
		.slice(0, 19)
		.replace("T", " ");
	const stored = await env.R2_BUCKET.get(snapshotKey);
	let archived: unknown;
	if (stored) archived = await readSnapshotJson(() => stored.json());
	else {
		const previousObject = await env.R2_BUCKET.get(
			feedFingerprintsKey(owner, feed),
		);
		const previous = previousObject
			? usableFingerprints(await previousObject.json(), provenanceKey)
			: {};
		const fingerprints: ListingFingerprints = {};
		const sources = new Set<string>();
		const changed: CatalogSnapshotItem[] = [];
		const seen: SeenListing[] = [];
		let changedParts = 0;
		let seenParts = 0;
		let changedCount = 0;
		const flush = async (final: boolean) => {
			while (
				changed.length >= SNAPSHOT_PART_SIZE ||
				(final && changed.length > 0)
			)
				await env.R2_BUCKET.put(
					snapshotPartKey(snapshotKey, changedParts++),
					JSON.stringify(changed.splice(0, SNAPSHOT_PART_SIZE)),
					{ httpMetadata: { contentType: "application/json" } },
				);
			while (seen.length >= SEEN_PART_SIZE || (final && seen.length > 0))
				await env.R2_BUCKET.put(
					seenPartKey(snapshotKey, seenParts++),
					JSON.stringify(seen.splice(0, SEEN_PART_SIZE)),
					{ httpMetadata: { contentType: "application/json" } },
				);
		};
		const manifest = await captureCatalogSnapshot(
			browser,
			captureUrl,
			captureExpression,
			async (_part, items) => {
				for (const item of items) {
					const provenance = item.rawData?.[provenanceKey];
					if (
						!provenance ||
						typeof provenance !== "object" ||
						Array.isArray(provenance)
					)
						throw new NonRetryableError(
							"Every listing must carry the declared feed provenance object",
						);
					const key = listingKey(item);
					const fingerprint = await fingerprintListing(item);
					fingerprints[key] = fingerprint;
					sources.add(item.source);
					if (previous[key] === fingerprint)
						seen.push([item.source, item.sourceAppId]);
					else {
						changed.push(item);
						changedCount++;
					}
				}
				await flush(false);
			},
		);
		await flush(true);
		await env.R2_BUCKET.put(
			pendingFingerprintsKey(snapshotKey),
			packFingerprints(provenanceKey, fingerprints),
			{ httpMetadata: { contentType: "application/json" } },
		);
		archived = {
			inputHash: inputHash,
			manifest,
			changedCount,
			sources: [...sources],
			startedAt,
		};
		await env.R2_BUCKET.put(snapshotKey, JSON.stringify(archived), {
			httpMetadata: { contentType: "application/json" },
		});
	}
	const parsed = snapshotArchiveSchema.safeParse(archived);
	if (
		!parsed.success ||
		parsed.data.changedCount > parsed.data.manifest.itemCount
	)
		throw new NonRetryableError("Snapshot archive is malformed");
	const {
		manifest,
		changedCount,
		sources,
		startedAt: archivedStartedAt,
	} = parsed.data;
	if (parsed.data.inputHash !== inputHash)
		throw new NonRetryableError("Snapshot input identity mismatch");
	return {
		itemCount: manifest.itemCount,
		changedCount,
		sources,
		startedAt: archivedStartedAt,
	};
}

export async function syncSnapshotBatch(
	env: CloudflareEnv,
	db: DbClient,
	snapshotKey: string,
	provenanceKey: string,
	index: number,
) {
	const { part, start, end } = locateSnapshotBatch(index);
	const partItems = await readR2JsonValue(
		env,
		snapshotPartKey(snapshotKey, part),
	);
	if (!Array.isArray(partItems))
		throw new NonRetryableError("Snapshot archive is malformed");
	const parsed = CatalogSnapshotPartSchema.safeParse(
		partItems.slice(start, end),
	);
	if (!parsed.success)
		throw new NonRetryableError("Snapshot archive is malformed");
	// Mark every listing this feed writes so a registry sync's
	// removal pass for the same source leaves it to this feed's
	// own reconciliation.
	const batch: SyncCatalogAppInput[] = parsed.data.map((item) => ({
		...item,
		rawData: {
			...(item.rawData ?? {}),
			[SNAPSHOT_FEED_MARKER]: provenanceKey,
		},
	}));
	const outcome = await runCatalogSyncBatch(batch, {
		normalize: (items) => normalizeCatalogAssets(env, items),
		sync: (items) =>
			bulkSyncCatalogAppsFromStore(db, items, {
				allowCreate: true,
				feedKey: env.CATALOG_FEED_NAME,
				assetBaseUrl: env.ASSETS_URL,
			}),
	});
	if (outcome.failed)
		throw new Error(
			`Snapshot batch ${index} failed: ${outcome.errors.join("; ")}`,
		);
	return {
		inserted: outcome.inserted,
		updated: outcome.updated,
		listings: batch.map((item) => ({
			source: item.source,
			sourceAppId: item.sourceAppId,
		})),
	};
}

export async function markUnchangedListingsSeen(
	env: CloudflareEnv,
	db: DbClient,
	snapshotKey: string,
	part: number,
	removalSources: Source[],
) {
	const parsed = seenPartSchema.safeParse(
		await readR2JsonValue(env, seenPartKey(snapshotKey, part)),
	);
	if (!parsed.success)
		throw new NonRetryableError("Snapshot archive is malformed");
	const seen = parsed.data;
	await markCatalogListingsSeen(
		db,
		seen.map(([source, sourceAppId]) => ({ source, sourceAppId })),
		new Date().toISOString(),
	);
	return seen.filter(([source]) => removalSources.includes(source));
}

export async function keepSnapshotFingerprints(
	env: CloudflareEnv,
	snapshotKey: string,
	owner: string,
	feed: string,
) {
	const pending = await env.R2_BUCKET.get(pendingFingerprintsKey(snapshotKey));
	if (!pending)
		throw new NonRetryableError("Snapshot fingerprints are missing");
	await env.R2_BUCKET.put(
		feedFingerprintsKey(owner, feed),
		await pending.text(),
		{ httpMetadata: { contentType: "application/json" } },
	);
}

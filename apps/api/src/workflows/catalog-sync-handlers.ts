import type { WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { DbClient } from "@tedix/db/client";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { seenPartCount } from "./catalog-snapshot-fingerprints";
import { snapshotBatchCount } from "./catalog-snapshot-parts";
import {
	detectSourceFromFilename,
	listR2Files,
	planCatalogFileBatchOffsets,
	processAndCheckpointR2FileBatch,
	processAndSyncUploadData,
} from "./catalog-sync-files";
import {
	captureSnapshotArchive,
	keepSnapshotFingerprints,
	markUnchangedListingsSeen,
	syncSnapshotBatch,
} from "./catalog-sync-snapshot";
import type {
	CatalogSyncProgress,
	CatalogSyncWorkflowParams,
} from "./catalog-sync-types";

const R2_BATCH_SIZE = 25;

export async function listCatalogSyncFiles(
	env: CloudflareEnv,
	step: WorkflowStep,
	r2Path: string,
) {
	const fileListJson = await step.do(
		"list-r2-files",
		{
			retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
			timeout: "1 minute",
		},
		async () => {
			const files = await listR2Files(env, r2Path);
			return JSON.stringify(files);
		},
	);

	const r2Files = JSON.parse(fileListJson) as string[];
	console.log(
		`[App Catalog Sync] Found ${r2Files.length} files in R2: ${r2Files.join(", ")}`,
	);
	return r2Files;
}

export async function syncCatalogR2Files(
	env: CloudflareEnv,
	db: DbClient,
	step: WorkflowStep,
	syncLogId: string,
	r2Files: string[],
	progress: CatalogSyncProgress,
) {
	// A registry file can contain hundreds of servers, and tool projection
	// performs multiple D1 operations per server. Keeping the whole file in
	// one step exceeded Cloudflare's five-minute attempt window.
	for (const filePath of r2Files) {
		const detectedSource = detectSourceFromFilename(filePath);
		if (!detectedSource) {
			console.log(
				`[App Catalog Sync] Skipping file (not a main data file): ${filePath}`,
			);
			continue;
		}

		const readablePath = filePath.slice(0, 64).replace(/[^a-zA-Z0-9]/g, "_");
		const pathHash = (await sha256Hex(filePath)).slice(0, 16);
		const fileStepName = `sync-file-${readablePath}-${pathHash}`;
		const firstResult = await step.do(
			`${fileStepName}-batch-0`,
			{
				retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
				timeout: "5 minutes",
			},
			async () => {
				return await processAndCheckpointR2FileBatch(
					env,
					db,
					syncLogId,
					filePath,
					detectedSource,
					0,
					R2_BATCH_SIZE,
					{
						appsDiscovered: progress.totalAppsDiscovered,
						appsUpdated: progress.totalInserted + progress.totalUpdated,
						appsFailed: progress.totalFailed,
					},
				);
			},
		);

		let fileInserted = firstResult.inserted;
		let fileUpdated = firstResult.updated;
		let fileFailed = firstResult.failed;
		const fileErrors = [...firstResult.errors];
		const batchOffsets = planCatalogFileBatchOffsets(
			firstResult.workItemsCount,
			R2_BATCH_SIZE,
		);

		for (const offset of batchOffsets.slice(1)) {
			const priorFileInserted = fileInserted;
			const priorFileUpdated = fileUpdated;
			const priorFileFailed = fileFailed;
			const batchResult = await step.do(
				`${fileStepName}-batch-${offset}`,
				{
					retries: {
						limit: 2,
						delay: "5 seconds",
						backoff: "exponential",
					},
					timeout: "5 minutes",
				},
				async () => {
					return await processAndCheckpointR2FileBatch(
						env,
						db,
						syncLogId,
						filePath,
						detectedSource,
						offset,
						R2_BATCH_SIZE,
						{
							appsDiscovered:
								progress.totalAppsDiscovered + firstResult.appsCount,
							appsUpdated:
								progress.totalInserted +
								progress.totalUpdated +
								priorFileInserted +
								priorFileUpdated,
							appsFailed: progress.totalFailed + priorFileFailed,
						},
					);
				},
			);
			fileInserted += batchResult.inserted;
			fileUpdated += batchResult.updated;
			fileFailed += batchResult.failed;
			fileErrors.push(...batchResult.errors);
		}

		console.log(
			`[App Catalog Sync] Synced ${firstResult.filename}: ${firstResult.appsCount} apps in ${batchOffsets.length} batches (${fileInserted} inserted, ${fileUpdated} updated, ${fileFailed} failed)`,
		);

		progress.totalAppsDiscovered += firstResult.appsCount;
		progress.totalInserted += fileInserted;
		progress.totalUpdated += fileUpdated;
		progress.totalFailed += fileFailed;
		progress.filesProcessed.push(firstResult.filename);
		if (!progress.sourcesProcessed.includes(firstResult.source)) {
			progress.sourcesProcessed.push(firstResult.source);
		}
		progress.allErrors.push(...fileErrors.slice(0, 10));

		// Track source app IDs for removal detection
		const existingIds = progress.sourceAppIds.get(firstResult.source) || [];
		progress.sourceAppIds.set(firstResult.source, [
			...existingIds,
			...firstResult.sourceAppIds,
		]);
	}
}

export async function syncCatalogSnapshot(
	env: CloudflareEnv,
	db: DbClient,
	step: WorkflowStep,
	payload: CatalogSyncWorkflowParams,
	progress: CatalogSyncProgress,
) {
	if (!payload.snapshotKey || !payload.snapshotProvenanceKey)
		throw new NonRetryableError("Snapshot archive and provenance are required");
	const snapshotKey = payload.snapshotKey;
	const provenanceKey = payload.snapshotProvenanceKey;
	const removalSources = payload.snapshotRemovalSources ?? [];
	const captureUrl = payload.snapshotUpstreamUrl;
	const captureExpression = payload.snapshotExpression;
	if (!captureUrl || !captureExpression || !env.BROWSER)
		throw new NonRetryableError(
			"Snapshot capture needs a source page, an expression and a browser",
		);
	const browser = env.BROWSER;
	const feed = payload.snapshotFeed ?? "snapshot";
	const owner = payload.snapshotOwner ?? "";
	const captured = await step.do(
		"capture-snapshot",
		{ retries: { limit: 2, delay: "30 seconds" }, timeout: "15 minutes" },
		async () => {
			return await captureSnapshotArchive(env, {
				snapshotKey,
				provenanceKey,
				owner,
				feed,
				captureUrl,
				captureExpression,
				browser,
				inputHash: payload.snapshotInputHash,
			});
		},
	);
	progress.totalAppsDiscovered = captured.itemCount;
	for (const source of captured.sources)
		if (!progress.sourcesProcessed.includes(source))
			progress.sourcesProcessed.push(source);
	for (
		let index = 0;
		index < snapshotBatchCount(captured.changedCount);
		index++
	) {
		const result = await step.do(
			`sync-snapshot-batch-${index}`,
			{
				retries: { limit: 2, delay: "10 seconds" },
				timeout: "5 minutes",
			},
			async () => {
				return await syncSnapshotBatch(
					env,
					db,
					snapshotKey,
					provenanceKey,
					index,
				);
			},
		);
		progress.totalInserted += result.inserted;
		progress.totalUpdated += result.updated;
		for (const item of result.listings) {
			if (removalSources.includes(item.source)) {
				const ids = progress.sourceAppIds.get(item.source) ?? [];
				ids.push(item.sourceAppId);
				progress.sourceAppIds.set(item.source, ids);
			}
		}
	}
	// Unchanged listings are not rewritten, but stale-listing cleanup
	// must still see that the store lists them.
	const unchangedCount = captured.itemCount - captured.changedCount;
	for (let part = 0; part < seenPartCount(unchangedCount); part++) {
		// Removal reconciliation needs every listing id the store still
		// shows, unchanged ones included.
		const stillListed = await step.do(
			`mark-unchanged-seen-${part}`,
			{
				retries: { limit: 2, delay: "10 seconds" },
				timeout: "2 minutes",
			},
			async () => {
				return await markUnchangedListingsSeen(
					env,
					db,
					snapshotKey,
					part,
					removalSources,
				);
			},
		);
		for (const [source, sourceAppId] of stillListed) {
			const ids = progress.sourceAppIds.get(source) ?? [];
			ids.push(sourceAppId);
			progress.sourceAppIds.set(source, ids);
		}
	}
	// Every listing is now written or marked, so the next import may
	// compare against this run.
	await step.do(
		"keep-fingerprints",
		{ retries: { limit: 2, delay: "10 seconds" }, timeout: "1 minute" },
		async () => {
			await keepSnapshotFingerprints(env, snapshotKey, owner, feed);
		},
	);
	progress.filesProcessed.push(snapshotKey);
	return captured.startedAt;
}

export async function syncCatalogUpload(
	env: CloudflareEnv,
	step: WorkflowStep,
	data: Record<string, unknown>,
	progress: CatalogSyncProgress,
) {
	const result = await step.do(
		"sync-upload-data",
		{
			retries: { limit: 2, delay: "5 seconds" },
			timeout: "10 minutes",
		},
		async () => {
			return await processAndSyncUploadData(env, data);
		},
	);

	progress.totalAppsDiscovered = result.appsCount;
	progress.totalInserted = result.inserted;
	progress.totalUpdated = result.updated;
	progress.totalFailed = result.failed;
	progress.filesProcessed.push("upload");
	progress.sourcesProcessed.push(result.source);
	progress.allErrors.push(...result.errors);
	progress.sourceAppIds.set(result.source, result.sourceAppIds);
}

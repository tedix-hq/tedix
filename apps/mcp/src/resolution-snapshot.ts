import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	contentFreeMcpException,
	createMcpLogger,
	mcpErrorCode,
	mcpFailureClass,
} from "./log";
import {
	CACHE_TIER_BUDGET_MS,
	StepBudgetExceededError,
	runCacheWrite,
	withStepBudget,
} from "./lib/step-budget";
import type { ResolvedApp } from "./resolution-types";

const log = createMcpLogger("mcp.resolution");

export const APP_RESOLUTION_TTL_MS = 60_000;
const APP_RESOLUTION_WRITE_RETRY_DELAY_MS = 1_000;

// Once the isolate has checked the epoch, it can reuse an R2 snapshot
// across colos without hydrating hundreds of tool schemas from apps/api.
// Negative results stay local so a new app isn't hidden across all colos.
export const APP_RESOLUTION_R2_HARD_TTL_MS = 600_000;
/**
 * Oldest snapshot that may stand in for a live lookup that is still running.
 * Only an app that no isolate refreshed for ten minutes gets this old.
 */
export const APP_RESOLUTION_SLOW_LOOKUP_MAX_AGE_MS = 24 * 60 * 60_000;

function appResolutionR2Key(cacheKey: string): string {
	// Keys are short and already opaque (`mcp-subdomain:<slug>` /
	// `custom:<domain>`); encode so a domain cannot escape the prefix.
	// Older gateways expect a full app and tool list at v1 custom keys.
	const version = cacheKey.startsWith("custom:") ? "v2" : "v1";
	return `app-resolution/${version}/${encodeURIComponent(cacheKey)}`;
}

function appResolutionEpochR2Key(cacheKey: string): string {
	return `app-resolution-epoch/v1/${encodeURIComponent(cacheKey)}`;
}

export async function readAppResolutionEpoch(
	bucket: R2Bucket,
	cacheKey: string,
	onHeaders?: () => void,
	onLegacyMarker?: (etag: string, epoch: string) => void,
): Promise<string | null> {
	const key = appResolutionEpochR2Key(cacheKey);
	const metadata = await bucket.head(key);
	onHeaders?.();
	if (!metadata) return null;
	if (metadata.customMetadata?.epoch) return metadata.customMetadata.epoch;

	// Markers written before metadata was added still carry the epoch in JSON.
	const object = await bucket.get(key);
	if (!object) return null;
	if (object.customMetadata?.epoch) {
		void object.body.cancel().catch(() => {});
		return object.customMetadata.epoch;
	}
	const value = (await object.json()) as { epoch?: unknown };
	if (typeof value?.epoch !== "string")
		throw new Error("Invalid app resolution epoch");
	onLegacyMarker?.(object.etag, value.epoch);
	return value.epoch;
}

/** Store the same epoch as metadata so later reads need one R2 request. */
export async function upgradeAppResolutionEpoch(
	bucket: R2Bucket,
	cacheKey: string,
	etag: string,
	epoch: string,
): Promise<void> {
	// A purge that already replaced the marker wins.
	await bucket.put(
		appResolutionEpochR2Key(cacheKey),
		JSON.stringify({ epoch }),
		{ customMetadata: { epoch }, onlyIf: { etagMatches: etag } },
	);
}

export async function writeAppResolutionEpochs(
	bucket: R2Bucket,
	keys: string[],
	epoch: string,
): Promise<void> {
	await Promise.all(
		keys.map((key) =>
			bucket.put(appResolutionEpochR2Key(key), JSON.stringify({ epoch }), {
				customMetadata: { epoch },
			}),
		),
	);
}

export function deleteAppResolutionSnapshots(
	bucket: R2Bucket,
	keys: string[],
): Promise<void> {
	return bucket.delete(keys.map(appResolutionR2Key));
}

export interface StoredAppResolution {
	cachedAt?: number;
	app?: ResolvedApp;
	epoch?: string | null;
}

/** Read the stored snapshot. Check its epoch and age before serving it. */
export async function readStoredAppResolution(
	env: CloudflareEnv,
	cacheKey: string,
): Promise<StoredAppResolution | null> {
	try {
		if (!("AGGREGATE_CACHE" in env) || !env.AGGREGATE_CACHE) return null;
		const bucket = env.AGGREGATE_CACHE;
		// Budgeted (get + body read together): an unbudgeted R2 hang here wedges
		// the shared in-flight resolver below into a silent hang. On the budget
		// tripping the helper emits the
		// structured diagnosis line and this read fails open to the live resolve.
		return await withStepBudget(
			"app_resolution_l2_read",
			CACHE_TIER_BUDGET_MS,
			(async () => {
				const obj = await bucket.get(appResolutionR2Key(cacheKey));
				if (!obj) return null;
				return (await obj.json()) as StoredAppResolution;
			})(),
			cacheKey,
		);
	} catch (error) {
		// A budget trip already emitted its structured diagnosis line.
		if (!(error instanceof StepBudgetExceededError)) {
			log.warn("App resolution cache read failed", {
				event: "resolution.cache_read_failed",
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			});
		}
		return null;
	}
}

/** The snapshot if it was stored under `epoch`, with its age. */
export function snapshotForEpoch(
	stored: StoredAppResolution | null,
	epoch: string | null,
): {
	value: ResolvedApp;
	stale: boolean;
	expired: boolean;
	cachedAt: number;
} | null {
	const value = stored?.app;
	if (!value?.app || (stored?.epoch ?? null) !== epoch) return null;
	const cachedAt = typeof stored?.cachedAt === "number" ? stored.cachedAt : 0;
	const age = Date.now() - cachedAt;
	return {
		value,
		stale: age >= APP_RESOLUTION_TTL_MS,
		expired: age >= APP_RESOLUTION_R2_HARD_TTL_MS,
		cachedAt,
	};
}

export async function writeAppResolutionR2(
	env: CloudflareEnv,
	cacheKey: string,
	value: ResolvedApp,
	epoch: string | null,
	cachedAt: number,
	ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
	const bucket = env.AGGREGATE_CACHE;
	if (!bucket) return;
	const startedAt = Date.now();
	let payloadBytes: number | undefined;
	let attempt = 1;
	try {
		const key = appResolutionR2Key(cacheKey);
		const appJson = JSON.stringify(value);
		const contentHash = await sha256Hex(appJson);
		const epochMetadata = epoch ?? "";
		await runCacheWrite(
			"app_resolution_l2_write",
			async () => {
				const existing = await bucket.head(key);
				const metadata = existing?.customMetadata;
				const storedAt = Number(metadata?.cachedAt);
				// Renew unchanged snapshots after a successful refresh halfway to
				// expiry, even if only warm isolates have been serving the app.
				if (
					metadata?.epoch === epochMetadata &&
					(storedAt > cachedAt ||
						(metadata.contentHash === contentHash &&
							cachedAt - storedAt < APP_RESOLUTION_R2_HARD_TTL_MS / 2))
				)
					return;

				// Check the marker after reading the ETag so an older refresh cannot
				// replace a snapshot already published under a newer epoch.
				const epochIsCurrent = async () =>
					(await readAppResolutionEpoch(bucket, cacheKey)) === epoch;
				if (!(await epochIsCurrent())) return;

				const body = `{"cachedAt":${cachedAt},"app":${appJson},"epoch":${JSON.stringify(epoch)}}`;
				payloadBytes = new TextEncoder().encode(body).byteLength;
				const options: R2PutOptions = {
					onlyIf: existing
						? { etagMatches: existing.etag }
						: new Headers({ "If-None-Match": "*" }),
					httpMetadata: { contentType: "application/json" },
					customMetadata: {
						epoch: epochMetadata,
						contentHash,
						cachedAt: String(cachedAt),
					},
				};

				for (;;) {
					try {
						// A lost precondition returns null; the other writer won.
						await bucket.put(key, body, options);
						return;
					} catch (error) {
						if (mcpErrorCode(error) !== "10058") throw error;
						if (attempt === 1) {
							await new Promise<void>((resolve) =>
								setTimeout(resolve, APP_RESOLUTION_WRITE_RETRY_DELAY_MS),
							);
						}
						// R2 can throttle concurrent PUTs before checking the
						// precondition. Recheck the same version before retrying.
						if (
							(await bucket.head(key))?.etag !== existing?.etag ||
							!(await epochIsCurrent())
						)
							return;
						if (attempt === 2) throw error;
						attempt++;
					}
				}
			},
			{ ctx, resource: cacheKey },
		);
	} catch (error) {
		const errorCode = mcpErrorCode(error);
		log.warn("App resolution cache write failed", {
			event: "resolution.cache_write_failed",
			outcome: "unavailable",
			...mcpFailureClass(error),
			...(errorCode && { errorCode }),
			...(payloadBytes !== undefined && { payloadBytes }),
			attempt,
			durationMs: Date.now() - startedAt,
			error: contentFreeMcpException(error),
		});
	}
}

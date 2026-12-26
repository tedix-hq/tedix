import { writeAggregateActivationEpoch } from "./aggregate-activation-epoch";
import { internalToolCache } from "./aggregate-internal-tool-cache";
import {
	aggregateSurfaceCache,
	releaseAggregateSchemaCaches,
} from "./aggregate-surface-cache";
import {
	AGGREGATE_SURFACE_R2_PREFIX,
	aggregateL2RequestFromHash,
	DISCOVERY_SHARD_PREFIX,
} from "./aggregate-surface-cache-key";

export async function purgeAggregateSurfaceCaches(env: CloudflareEnv) {
	let deleted = 0;
	let l2Deleted = 0;
	const activationEpoch = crypto.randomUUID();
	await writeAggregateActivationEpoch(env, activationEpoch);
	if ("AGGREGATE_CACHE" in env && env.AGGREGATE_CACHE) {
		const l2Requests: Request[] = [];
		// One object per aggregate host — a short list, never paginated in
		// practice, but honor cursors so growth cannot silently strand
		// stale snapshots.
		let cursor: string | undefined;
		do {
			const page = await env.AGGREGATE_CACHE.list({
				prefix: AGGREGATE_SURFACE_R2_PREFIX,
				...(cursor ? { cursor } : {}),
			});
			if (page.objects.length > 0) {
				l2Requests.push(
					...page.objects.map((object) =>
						aggregateL2RequestFromHash(object.key.split("/").at(-1)!),
					),
				);
				await env.AGGREGATE_CACHE.delete(
					page.objects.map((object) => object.key),
				);
				deleted += page.objects.length;
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		do {
			const page = await env.AGGREGATE_CACHE.list({
				prefix: DISCOVERY_SHARD_PREFIX,
				...(cursor ? { cursor } : {}),
			});
			if (page.objects.length > 0) {
				await env.AGGREGATE_CACHE.delete(
					page.objects.map((object) => object.key),
				);
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		if (typeof caches !== "undefined" && caches.default) {
			for (const request of l2Requests) {
				if (await caches.default.delete(request)) l2Deleted++;
			}
		}
	}
	const localEntries = aggregateSurfaceCache.size + internalToolCache.size;
	releaseAggregateSchemaCaches("discard");
	return { deleted, l2Deleted, localEntries, activationEpoch };
}

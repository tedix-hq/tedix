import { WorkerEntrypoint } from "cloudflare:workers";
import {
	type DiscoveryShardRebuild,
	rebuildDiscoveryShards,
} from "./aggregate-discovery-shard-refresh";
import { aggregateAndPrefixTools } from "./aggregate-surface";

/**
 * Builds Connect discovery shards in its own invocation, so their CPU is not
 * billed to the request that found them missing or stale. Reached only
 * through this Worker's `ctx.exports` loopback binding: no route or other
 * Worker binds it. See `refreshDiscoveryShards`.
 */
export class DiscoveryShardRebuildEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
	async rebuild(input: DiscoveryShardRebuild): Promise<void> {
		const { withCoreStore, trackedExecutionContext, TRACKED_CLOSE_DELAY_MS } =
			await import("@tedix/db/core-store/scope");
		const ctx = trackedExecutionContext(this.ctx);
		const activation = { value: input.activationEpoch, cacheable: true };
		await withCoreStore(
			this.env,
			() =>
				rebuildDiscoveryShards(input.entries, (entry) =>
					aggregateAndPrefixTools(
						[{ ...entry, projection: "contract" }],
						this.env,
						new Set(),
						ctx,
						input.rootSlug,
						activation,
						false,
					),
				),
			(promise) => this.ctx.waitUntil(promise),
			TRACKED_CLOSE_DELAY_MS,
			"rpc discovery_shard_rebuild",
		);
		console.log(
			JSON.stringify({
				_cm: "aggregate",
				event: "discovery_shard_rebuilt",
				entryCount: input.entries.length,
			}),
		);
	}
}

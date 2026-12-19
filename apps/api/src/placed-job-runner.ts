import { DurableObject } from "cloudflare:workers";
import { isolateColo } from "@tedix/worker-kit/colo";
import { jobKind, serveRelay } from "./placed-relay";
import { loadApp, tracked } from "./worker-dispatch";

/** Cron work, inside the D1 query ledger; runs where placed-relay.ts sends it. */
export async function runScheduled(
	controller: ScheduledController,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<void> {
	const [
		{ default: handlers },
		{ withD1Ledger },
		{ withCoreStore, trackCoreStoreWork, TRACKED_CLOSE_DELAY_MS },
	] = await Promise.all([
		loadApp(),
		import("@tedix/db/slow-query"),
		import("@tedix/db/core-store/scope"),
	]);
	// D1 allows six simultaneous connections; all job clients share this budget.
	await withD1Ledger(
		`cron ${controller.cron}`,
		() =>
			withCoreStore(
				env,
				() =>
					handlers.scheduled(controller, env, tracked(ctx, trackCoreStoreWork)),
				(promise) => ctx.waitUntil(promise),
				TRACKED_CLOSE_DELAY_MS,
			),
		{
			maxInFlight: 6,
			analytics: { sink: env.D1_REQUESTS, worker: "tedix-api" },
		},
	);
}

/** Queue work, inside the D1 query ledger; runs where placed-relay.ts sends it. */
export async function runQueue(
	batch: { queue: string; messages: readonly unknown[] },
	env: CloudflareEnv,
	ctx: { waitUntil: (p: Promise<unknown>) => void },
): Promise<void> {
	const [
		{ default: handlers },
		{ withD1Ledger },
		{ withCoreStore, trackCoreStoreWork, TRACKED_CLOSE_DELAY_MS },
	] = await Promise.all([
		loadApp(),
		import("@tedix/db/slow-query"),
		import("@tedix/db/core-store/scope"),
	]);
	await withD1Ledger(
		`queue ${batch.queue}`,
		() =>
			withCoreStore(
				env,
				() => handlers.queue(batch, env, tracked(ctx, trackCoreStoreWork)),
				(promise) => ctx.waitUntil(promise),
				TRACKED_CLOSE_DELAY_MS,
			),
		{
			maxInFlight: 6,
			analytics: { sink: env.D1_REQUESTS, worker: "tedix-api" },
		},
	);
}

/**
 * Runs cron events and queue batches near D1 for `placed-relay.ts`: one of
 * PLACED_JOB_RUNNERS named objects created with a Western Europe location
 * hint. Separately named objects also coordinate identity cache directory writes.
 * Only this Worker can reach these objects.
 */
export class PlacedJobRunner extends DurableObject<CloudflareEnv> {
	#registerIdentityRoutingCacheKeys?: ReturnType<
		typeof import("@tedix/db/queries/deletion-inventory/identity-routing-cache-keys").createIdentityRoutingCacheKeyRegistrar
	>;

	async ensureIdentityRoutingCacheKeys(
		owners: readonly string[],
		key: string,
		minimumExpiry: number,
		leaseExpiry: number,
	) {
		if (!this.#registerIdentityRoutingCacheKeys) {
			const [
				{ createDbQueryClient },
				{ createIdentityRoutingCacheKeyRegistrar },
			] = await Promise.all([
				import("@tedix/db/query-client"),
				import("@tedix/db/queries/deletion-inventory/identity-routing-cache-keys"),
			]);
			this.#registerIdentityRoutingCacheKeys ??=
				createIdentityRoutingCacheKeyRegistrar(
					createDbQueryClient(this.env.DB),
				);
		}
		return this.#registerIdentityRoutingCacheKeys(
			owners,
			key,
			minimumExpiry,
			leaseExpiry,
		);
	}

	override async fetch(request: Request): Promise<Response> {
		const kind = jobKind(request);
		if (!kind) return new Response("Unknown job", { status: 404 });
		console.log(
			JSON.stringify({
				_tr: "placed_job",
				kind,
				colo: isolateColo() ?? "pending",
			}),
		);
		return serveRelay(kind, request, this.env, {
			scheduled: runScheduled,
			queue: runQueue,
		});
	}
}

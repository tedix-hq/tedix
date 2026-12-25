import type { Env } from "./env";
import { cleanupThemeCandidates } from "./theme-candidate-cleanup";
import { handleCmsRequest } from "./cms-site-fetch";
import { sweepCmsRestorePermitLeases } from "./cms-restore-permit-leases";
import {
	cmsQueryDb,
	freshCmsQueryDb,
	withCmsCoreStore,
	trackedCmsContext,
} from "./core-store";
import { lookupOrg } from "./cms-org-info";
import { listActiveBundles } from "./tenant-bundles";
import { deleteExpiredCmsBundleRetentionPermits } from "@tedix/db/queries/cms-restore-fences/permits";
import { getCmsRestoreEpoch } from "@tedix/db/queries/cms-restore-fences/fences";
import type { TenantBundle } from "@tedix/db/schema/tenant-bundles";
import {
	type CmsSiteDrillIdentity,
	readSiteDrillIdentity,
} from "./cms-site-drill-identity";
import { runScheduledFanout } from "./scheduled-fanout";
import { fixedSiteCronPauseDecision } from "./cms-site-cron-pause";
import { retainTenantBundles } from "./bundle-retention";
import { getTenantEntrypoint } from "./tenant-entrypoint";
import { deriveTenantInternalAuthToken } from "./tenant-internal-auth";
import { deriveTenantHumanAuthKey } from "./tenant-human-auth";
import { runScheduledTenantWithPermit } from "./scheduled-restore-permits";
import { TRACKED_CLOSE_DELAY_MS } from "@tedix/db/core-store/scope";

/**
 * CMS Runtime Worker
 *
 * Each tenant's Astro+Emdash bundle is loaded into a per-isolate V8 sandbox
 * via the worker_loader (Dynamic Workers) binding. The EmDashDB Durable Object
 * namespace is injected as DB_DO; per-tenant R2 / KV are exposed to the
 * isolate as RPC `WorkerEntrypoint` stubs because Dynamic Workers cannot
 * accept native R2 bindings yet (see Cloudflare docs:
 *   https://developers.cloudflare.com/dynamic-workers/usage/bindings/ ).
 *
 * Routing:
 *   {slug}.cms.tedix.dev/*       (production)
 *   {slug}.cms.tedix.tech/*      (development)
 *
 * Flow:
 *   1. Extract slug from Host.
 *   2. Look up org in the core store (cached 5 min per isolate).
 *   3. Look up active bundle row (`tenant_bundles`) for that slug.
 *   4. Fetch main + chunked modules from R2 TENANT_BUNDLES.
 *   5. Build TenantR2 / TenantSession RPC stubs with per-tenant `props`.
 *   6. env.LOADER.get(slug, factory) → forward request to entrypoint.
 */

export { CmsOutboundProxy } from "./outbound-proxy";
export { CmsRecoveryWorkflow } from "./cms-recovery-workflow";
export { CmsPitrSelfTestWorkflow } from "./cms-pitr-self-test-workflow";
export { CmsSiteRestoreDrillWorkflow } from "./cms-site-restore-drill-workflow";
export { CmsSiteRestoreWorkflow } from "./cms-site-restore-workflow";
export { TenantAiSearch } from "./tenant-ai-search";
export { TenantPluginHost } from "./tenant-plugin-executor";
export { TenantPluginKvBridge } from "./tenant-plugin-kv-bridge";

export {
	ThemePreviewDatabase,
	ThemePreviewMedia,
	ThemePreviewOutbound,
	ThemePreviewSession,
} from "./theme-preview-bindings";
// Cloudflare uses these exports for loopback bindings and the loader tail.
export {
	TenantCachedAssets,
	TenantEmDashDB,
	TenantR2,
	TenantSession,
} from "./tenant-storage";
export { TenantRuntimeFailureTail } from "./tenant-failure-tail";

interface TenantScheduledFetcher extends Fetcher {
	ready(): Promise<true>;
	scheduled?: (
		controller: ScheduledController,
		completed: () => Promise<void>,
	) => Promise<{ ok: true } | { ok: false; error: string }>;
}

const runtime = {
	fetch: handleCmsRequest,

	async scheduled(
		controller: ScheduledController,
		env: Env,
		ctx: ExecutionContext,
	): Promise<void> {
		const startedAt = Date.now();
		ctx.waitUntil(
			cleanupThemeCandidates(env.TENANT_BUNDLES).catch((error) =>
				console.error("cms.theme-candidate.cleanup-failed", error),
			),
		);
		try {
			await sweepCmsRestorePermitLeases(cmsQueryDb(env), true);
		} catch (error) {
			console.error("[cms-runtime] restore lease sweep failed:", error);
		}
		// Only retention runs have a platform-bounded lifetime.
		// The production cron reaches :10 UTC once per hour.
		if (new Date(controller.scheduledTime).getUTCMinutes() === 10) {
			ctx.waitUntil(
				deleteExpiredCmsBundleRetentionPermits(cmsQueryDb(env), {
					limit: 1_000,
				}).then(
					(removed) => {
						if (removed > 0)
							console.info(
								"[cms-runtime] expired bundle retention permits removed",
								{
									removed,
								},
							);
					},
					(error) =>
						console.error(
							"[cms-runtime] bundle retention permit sweep failed:",
							error,
						),
				),
			);
		}
		const accountId = env.CF_ACCOUNT_ID;
		const r2Token = env.CLOUDFLARE_R2_API_TOKEN;
		if (!accountId || !r2Token) {
			console.error(
				"[cms-runtime] scheduled fanout misconfigured: missing CF_ACCOUNT_ID or CLOUDFLARE_R2_API_TOKEN",
			);
			return;
		}

		let bundles: TenantBundle[];
		try {
			bundles = await listActiveBundles(env);
		} catch (err) {
			console.error(
				"[cms-runtime] scheduled fanout bundle lookup failed:",
				err,
			);
			return;
		}

		let siteDrill: CmsSiteDrillIdentity | null = null;
		try {
			siteDrill = await readSiteDrillIdentity(env.RECOVERY_STORAGE);
		} catch (error) {
			console.error(
				"[cms-runtime] site restore drill configuration unreadable:",
				error,
			);
		}

		const permitContext = {
			waitUntil: (task: Promise<unknown>) => ctx.waitUntil(task),
			abort: (error: Error) => ctx.abort(error),
			withDb: freshCmsQueryDb(env),
		};
		const counters = await runScheduledFanout(
			bundles,
			async (bundle, attempted) => {
				const slug = bundle.slug;
				const org = await lookupOrg(env, slug);
				if (!org) {
					console.warn(
						`[cms-runtime] scheduled fanout skipped ${slug}: no CMS org`,
					);
					return "skipped";
				}
				const pause = await fixedSiteCronPauseDecision(
					env.RECOVERY_STORAGE,
					{
						siteId: org.siteId,
						slug,
					},
					siteDrill,
				);
				if (pause.pause) {
					console.warn(
						`[cms-runtime] scheduled fanout skipped ${slug}: ${pause.reason}`,
					);
					return "skipped";
				}
				const restoreEpoch = await getCmsRestoreEpoch(cmsQueryDb(env), {
					siteId: org.siteId,
					slug,
				});
				if (restoreEpoch === null) {
					return "skipped";
				}

				await retainTenantBundles(
					env,
					cmsQueryDb(env),
					{
						siteId: org.siteId,
						slug,
						restoreEpoch,
					},
					permitContext,
				);

				const tenantEntrypoint = getTenantEntrypoint(env, ctx, {
					invocation: "scheduled",
					accountId,
					r2Token,
					bundle,
					// Same deterministic derivation as the request path, so a cron
					// fanout that wins the loader cache miss bakes an identical env.
					internalAuthToken: await deriveTenantInternalAuthToken(
						env.CMS_INTERNAL_AUTH_TOKEN,
						slug,
						bundle.version,
						restoreEpoch,
					),
					humanAuthKey:
						org.humanAssertionBundleEtag === bundle.etag
							? await deriveTenantHumanAuthKey({
									sharedToken: env.CMS_INTERNAL_AUTH_TOKEN,
									siteId: org.siteId,
									slug,
									bundleEtag: bundle.etag,
								})
							: undefined,
					org,
					slug,
					restoreEpoch,
					// Off-request: there is no response to carry Server-Timing, so
					// this is a sink for the loader factory's own instrumentation.
					spans: {},
				}) as TenantScheduledFetcher;
				if (typeof tenantEntrypoint.scheduled !== "function") {
					console.warn(
						`[cms-runtime] scheduled fanout skipped ${slug}: tenant entrypoint has no scheduled handler`,
					);
					return "skipped";
				}

				// Cron pauses drain exact scheduled permits separately from shared nested work.
				const permitted = await runScheduledTenantWithPermit(
					cmsQueryDb(env),
					env.RECOVERY_STORAGE,
					{ siteId: org.siteId, slug, restoreEpoch },
					{
						ready: () => tenantEntrypoint.ready(),
						scheduled: (completed) => {
							attempted();
							return tenantEntrypoint.scheduled!(
								{
									cron: controller.cron,
									scheduledTime: controller.scheduledTime,
								} as ScheduledController,
								completed,
							);
						},
					},
					permitContext,
				);
				if (!permitted.admitted) {
					console.warn(
						`[cms-runtime] scheduled fanout skipped ${slug}: scheduled write permit unavailable`,
					);
				} else {
					if (!permitted.value.ok) throw new Error(permitted.value.error);
					return "succeeded";
				}
				return "skipped";
			},
			(bundle, err) => {
				console.error(
					`[cms-runtime] scheduled fanout failed for ${bundle.slug}:`,
					err,
				);
			},
		);

		console.log(
			`[cms-runtime] scheduled fanout complete cron=${controller.cron} tenants=${bundles.length} attempted=${counters.attempted} succeeded=${counters.succeeded} skipped=${counters.skipped} failed=${counters.failed} durationMs=${Date.now() - startedAt}`,
		);
	},
} satisfies ExportedHandler<Env>;

export default {
	fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
		withCmsCoreStore(
			env,
			() => runtime.fetch(request, env, trackedCmsContext(ctx)),
			(promise) => ctx.waitUntil(promise),
			TRACKED_CLOSE_DELAY_MS,
			`${request.method} ${new URL(request.url).pathname}`,
		),
	scheduled: (
		controller: ScheduledController,
		env: Env,
		ctx: ExecutionContext,
	) =>
		withCmsCoreStore(
			env,
			() => runtime.scheduled(controller, env, trackedCmsContext(ctx)),
			(promise) => ctx.waitUntil(promise),
			TRACKED_CLOSE_DELAY_MS,
			`cron ${controller.cron}`,
		),
} satisfies ExportedHandler<Env>;

export { EmDashDB } from "./emdash-db";

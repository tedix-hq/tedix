import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type {
	RetentionCleanupContext,
	RetentionStep,
} from "./retention-maintenance";

export function catalogRetentionSteps({
	env,
	runId,
	db,
	scheduledDate,
}: RetentionCleanupContext) {
	const maintenance = () => import("@tedix/db/queries/catalog/maintenance");
	const snapshots: RetentionStep = {
		id: "catalog-snapshots",
		run: async () => {
			const { purgeOldCatalogSnapshots } =
				await import("../services/catalog-snapshot-retention");
			const { deleted } = await purgeOldCatalogSnapshots({
				bucket: env.R2_BUCKET,
				now: scheduledDate,
			});
			return { catalogSnapshotsDeleted: deleted };
		},
	};
	const healthAndChanges: RetentionStep[] = [
		{
			id: "health-history",
			run: async () => ({
				healthHistoryDeleted: await (
					await maintenance()
				).deleteOldHealthHistory(db, 30),
			}),
		},
		// app_catalog_changes had NO retention and grew pure-append to 115,949
		// rows of non-financial catalog-diff telemetry. 90d (matching
		// audit_events) keeps a full quarter of diff history for drift
		// investigation while capping growth; the delete is internally batched
		// so the historical backlog drains over successive nights.
		{
			id: "catalog-changes",
			run: async () => ({
				catalogChangesDeleted: await (
					await maintenance()
				).deleteOldCatalogChanges(db, 90),
			}),
		},
		{
			id: "tool-tests",
			run: async () => ({
				toolTestsDeleted: await (
					await maintenance()
				).deleteOldToolTests(db, 30),
			}),
		},
	];
	const driftAndLifecycle: RetentionStep[] = [
		{
			id: "drift-reports",
			run: async () => {
				const { deleteOldDriftReports } =
					await import("@tedix/db/queries/catalog/drift-reports");
				return { driftReportsDeleted: await deleteOldDriftReports(db, 30) };
			},
		},
		// Catalog monitoring is diagnostic; its failure must never suppress the
		// independent catalog lifecycle writes.
		{
			id: "catalog-lifecycle",
			run: async () => {
				const {
					getStaleUnhealthyAppCount,
					autoDisableDeadMcpCatalogApps,
					autoHideUnhealthyCatalogApps,
					autoDelistStaleCatalogAppsWithStats,
				} = await import("@tedix/db/queries/catalog/scheduled-maintenance");

				try {
					const staleCount = await getStaleUnhealthyAppCount(db, 14);
					if (staleCount > 0) {
						console.warn(
							`[Scheduled] WARNING: ${staleCount} apps have been unhealthy for 14+ days`,
						);
					}
				} catch (error) {
					console.warn({
						event: "retention_cleanup.unhealthy_app_count_failed",
						exception: safeExceptionTopology(error),
					});
				}

				const hiddenCount = await autoHideUnhealthyCatalogApps(db, 30);
				if (hiddenCount > 0) {
					console.log(
						`[Scheduled] Auto-hidden ${hiddenCount} apps (unhealthy 30+ days)`,
					);
				}

				const disabledDeadMcp = await autoDisableDeadMcpCatalogApps(db, {
					minConsecutiveFailures: 3,
					minLastScanAgeHours: 24,
					limit: 100,
				});
				if (disabledDeadMcp.disabled > 0) {
					console.log(
						`[Scheduled] Auto-disabled ${disabledDeadMcp.disabled} dead MCP catalog apps (zero tools/resources/prompts, repeated scan failures)`,
					);
				}

				const delisted = await autoDelistStaleCatalogAppsWithStats(db, 21);
				if (delisted.delisted > 0 || delisted.skippedProtected > 0) {
					console.log(
						`[Scheduled] Auto-delisted ${delisted.delisted} apps (not seen in 21+ days; skipped ${delisted.skippedProtected} manual/auth-gated)`,
					);
				}
			},
		},
		// Safety net for the shadowed-variant flags the public catalog list
		// reads; sync, scans, merges and slug reassignment refresh them on
		// write. Placed after the lifecycle writes because visibility changes
		// move them; when a resumed run puts it first it is one day behind.
		{
			id: "catalog-shadowed-variants",
			run: async () => {
				const { refreshCatalogShadowedVariants } =
					await import("@tedix/db/queries/catalog/vendor-shadow-refresh");
				const shadowed = await refreshCatalogShadowedVariants(db);
				if (shadowed.flagged > 0 || shadowed.cleared > 0) {
					console.log(
						`[Scheduled] Shadowed catalog variants: ${shadowed.flagged} flagged, ${shadowed.cleared} cleared`,
					);
				}
			},
		},
		{
			id: "catalog-integrity-workflow",
			run: async () => {
				const integrityWorkflow = await env.CATALOG_INTEGRITY_WORKFLOW.create({
					id: `catalog-integrity-${runId}`,
					params: { source: "cron", apply: true, limit: 10_000 },
				});
				console.log(
					`[Scheduled] CatalogIntegrityWorkflow started: ${integrityWorkflow.id}`,
				);
			},
		},
	];
	return { snapshots, healthAndChanges, driftAndLifecycle };
}

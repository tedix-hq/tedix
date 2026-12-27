import type {
	RetentionCleanupContext,
	RetentionStep,
} from "./retention-maintenance";

export function runtimeRetentionSteps({
	env,
	db,
	scheduledDate,
}: RetentionCleanupContext) {
	const maintenance = () => import("@tedix/db/queries/catalog/maintenance");
	const receiptsAndResults: RetentionStep[] = [
		{
			id: "api-key-usage-receipts",
			run: async ({ deadlineMs }) => {
				const { pruneApiKeyUsageReceipts } =
					await import("@tedix/db/queries/api-keys/usage");
				let deleted = 0;
				while (Date.now() < deadlineMs) {
					const count = await pruneApiKeyUsageReceipts(db, scheduledDate);
					deleted += count;
					if (count < 1_000) break;
				}
				return { apiKeyUsageReceiptsDeleted: deleted };
			},
		},
		{
			id: "gadget-state-mutation-receipts",
			run: async ({ deadlineMs }) => {
				const {
					GADGET_STATE_RECEIPT_PRUNE_BATCH_SIZE,
					pruneGadgetStateMutationReceipts,
				} = await import("@tedix/db/queries/os-workspaces/gadget-state");
				let deleted = 0;
				while (Date.now() < deadlineMs) {
					const count = await pruneGadgetStateMutationReceipts(
						db,
						scheduledDate,
					);
					deleted += count;
					if (count < GADGET_STATE_RECEIPT_PRUNE_BATCH_SIZE) break;
				}
				return { gadgetStateMutationReceiptsDeleted: deleted };
			},
		},
		{
			id: "kernel-tool-results",
			run: async ({ deadlineMs }) => {
				const { cleanupKernelToolResults } =
					await import("../services/kernel-tool-result-retention");
				const limit = 50;
				let deleted = 0;
				while (Date.now() < deadlineMs) {
					const cleanup = await cleanupKernelToolResults({
						db,
						bucket: env.TEDI_R2_BUCKET,
						now: scheduledDate,
						limit,
					});
					deleted += cleanup.deleted;
					if (cleanup.attempted < limit) break;
				}
				return { kernelToolResultsDeleted: deleted };
			},
		},
	];
	const abandonedCron: RetentionStep = {
		id: "platform-cron-abandoned",
		run: async () => {
			const { terminalizeAbandonedPlatformCronExecutions } =
				await import("@tedix/db/queries/platform-cron-executions/executions");
			return {
				platformCronExecutionsAbandoned:
					await terminalizeAbandonedPlatformCronExecutions(
						db,
						scheduledDate.toISOString(),
					),
			};
		},
	};
	const runtimeHistory: RetentionStep[] = [
		{
			id: "browser-sign-ins",
			run: async () => {
				const { pruneBrowserSignIns } =
					await import("@tedix/db/queries/browser-sign-ins");
				return {
					browserSignInsDeleted: await pruneBrowserSignIns(
						db,
						scheduledDate.toISOString(),
					),
				};
			},
		},
		{
			id: "tedi-snapshots",
			run: async () => {
				const { cleanupOldSnapshots } =
					await import("@tedix/db/queries/tedi-runtime-records");
				return { snapshotsDeleted: await cleanupOldSnapshots(db, 7) };
			},
		},
		// Preserve all call-cost rows, including failed and unpriced usage evidence.
		// audit_events, tedi_runtime_events, kernel_runtime_events,
		// platform_cron_executions, tedi_usage_events, widget_events and
		// workflow_runs are NOT deleted here. "Keep logs": their rows leave the main database only
		// through the policy-driven engine (jobs/d1-retention.ts), which copies
		// each row to the logs database and R2 and verifies the copy before
		// removing it.
		//
		// Non-financial append-only telemetry/evidence ledgers (tedi_call_costs
		// and mcp_payment_events are deliberately EXCLUDED — financial
		// evidence). Batched; 90d for operational ledgers, 180d for evidence
		// used in longer-range before/after windows.
		{
			id: "tedi-cron-executions",
			run: async () => ({
				cronExecutionsDeleted: await (
					await maintenance()
				).deleteOldCronExecutions(db, 90),
			}),
		},
		{
			id: "skill-usage-events",
			run: async () => ({
				skillUsageDeleted: await (
					await maintenance()
				).deleteOldSkillUsageEvents(db, 90),
			}),
		},
		{
			id: "runtime-submissions",
			run: async () => ({
				runtimeSubmissionsDeleted: await (
					await maintenance()
				).deleteOldRuntimeSubmissions(db, 90),
			}),
		},
		{
			id: "learning-interaction-events",
			run: async () => ({
				learningEventsDeleted: await (
					await maintenance()
				).deleteOldLearningInteractionEvents(db, 180),
			}),
		},
		{
			id: "harness-eval-results",
			run: async () => ({
				harnessEvalResultsDeleted: await (
					await maintenance()
				).deleteOldHarnessEvalResults(db, 180),
			}),
		},
		{
			id: "harness-eval-runs",
			run: async () => ({
				harnessEvalRunsDeleted: await (
					await maintenance()
				).deleteOldHarnessEvalRuns(db, 180),
			}),
		},
		{
			id: "trace-bundles",
			run: async () => ({
				traceBundlesDeleted: await (
					await maintenance()
				).deleteOldTraceBundles(db, 180),
			}),
		},
		// The graph-projection outbox: batching lives inside the query so the
		// pass count cannot drift from the count the query verifies progress
		// against (a `RETURNING` row count reports MATCHED rows, which once hid
		// five nights of no-op deletes). 50 deletes of 250 rows: small D1
		// writes, up to 12,500 rows a night, well above the few thousand rows a
		// day the triggers append.
		{
			id: "graph-projection-outbox",
			run: async () => {
				const { pruneAcknowledgedGraphProjectionEvents } =
					await import("@tedix/db/queries/graph-projection/prune");
				return {
					projectionEventsDeleted: await pruneAcknowledgedGraphProjectionEvents(
						db,
						{ limit: 250, maxBatches: 50 },
					),
				};
			},
		},
	];
	// Audit events stay 90 days in D1; each finished day is copied to the
	// organization's R2 storage and kept indefinitely. The
	// export takes its own budget, never past this step's deadline.
	const auditExport: RetentionStep = {
		id: "audit-daily-export",
		run: async ({ deadlineMs }) => {
			const { runAuditDailyExport } =
				await import("../services/audit-daily-export");
			const auditExport = await runAuditDailyExport({
				db,
				bucket: env.R2_BUCKET,
				now: scheduledDate,
				budgetMs: Math.max(
					0,
					Math.min(5 * 60_000, deadlineMs - Date.now() - 5_000),
				),
			});
			console.log(
				JSON.stringify({ event: "audit.daily_export.run", ...auditExport }),
			);
			return {
				auditExportObjectsWritten: auditExport.objectsWritten,
				auditExportObjectsDeleted: auditExport.objectsDeleted,
			};
		},
	};
	return { receiptsAndResults, abandonedCron, runtimeHistory, auditExport };
}

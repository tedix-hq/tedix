import { and, eq, exists, isNotNull, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonRead } from "../../core-store/dialect";
import { isAutoSyncableDrift, readAutoSyncPolicy } from "./catalog-auto-sync";
import { catalogTables } from "./catalog-tables";
import {
	collectDuplicateSlugIssues,
	collectLeakageIssues,
	collectMissingCatalogFieldIssues,
	collectMissingSourceIdIssues,
	collectPublicPresentationIssues,
	collectStaleLastSeenIssues,
	DEFAULT_STALE_LAST_SEEN_DAYS,
	QUALITY_ISSUE_LIMIT,
	scopedToCatalogApp,
	type CatalogQualityIssue,
	type CatalogQualityReport,
	type RunCatalogIntegrityOptions,
} from "./catalog-quality-issues";
import { resolveDriftReport, saveDriftReport } from "./drift-reports";
import { checkCatalogIntegrity } from "@tedix/db/queries/catalog/catalog-integrity";
import { syncCatalogToolsToApp } from "./sync-tools-to-app";
import { shouldProjectCatalogToolsFromBaseApp } from "./tool-source-policy";
import {
	checkUpstreamDrift,
	type ListCatalogUpstreamTools,
} from "./upstream-drift";
import { reportUnclassifiedWriteCapability } from "./write-capability";

type CatalogDriftCandidate = {
	id: string;
	name: string;
	baseUrl: string | null;
	mcpEndpointNormalized: string | null;
	healthStatus: string | null;
	toolSource: "upstream_mcp" | "openapi" | "google-discovery" | "tedix_app";
};

type AppMetadataRecord = {
	id: string;
	name: string;
	metadata: unknown;
};

export async function buildCatalogQualityReport(
	db: DbClient,
	options: RunCatalogIntegrityOptions = {},
): Promise<CatalogQualityReport> {
	const staleLastSeenDays = Math.min(
		Math.max(options.staleLastSeenDays ?? DEFAULT_STALE_LAST_SEEN_DAYS, 1),
		365,
	);
	const issueGroups = await Promise.all([
		collectMissingCatalogFieldIssues(db, options),
		collectPublicPresentationIssues(db, options),
		collectMissingSourceIdIssues(db, options),
		collectLeakageIssues(db, options),
		collectDuplicateSlugIssues(db, options),
		collectStaleLastSeenIssues(db, { ...options, staleLastSeenDays }),
	]);
	const issues = issueGroups.flat().slice(0, QUALITY_ISSUE_LIMIT);
	const errorCount = issues.filter(
		(issue) => issue.severity === "error",
	).length;
	const warningCount = issues.length - errorCount;

	return {
		checkedAt: new Date().toISOString(),
		catalogAppId: options.catalogAppId ?? null,
		staleLastSeenDays,
		issueCount: issues.length,
		errorCount,
		warningCount,
		issues,
		summary: `${issues.length} catalog quality issue(s): ${errorCount} error(s), ${warningCount} warning(s).`,
	};
}

export async function runCatalogIntegrityMaintenance(
	db: DbClient,
	options: RunCatalogIntegrityOptions = {},
) {
	const integrity = await checkCatalogIntegrity(db, {
		apply: options.apply ?? true,
		limit: options.limit ?? 10_000,
		catalogAppId: options.catalogAppId,
	});
	const qualityReport = await buildCatalogQualityReport(db, options);
	// Standing backlog of tools nobody has classified. Rides this workflow (cron
	// + workflow_runs ledger + operator endpoint) rather than a one-off script,
	// because a script nobody re-runs is exactly the invisible backlog the
	// declarative column exists to expose.
	const writeCapabilityReport = await reportUnclassifiedWriteCapability(db);

	return {
		...integrity,
		qualityReport,
		writeCapabilityReport,
		summary: `${integrity.summary} ${qualityReport.summary} ${writeCapabilityReport.summary}`,
	};
}

export type RunCatalogDriftOptions = {
	limit?: number;
	catalogAppId?: string;
	autoSync?: boolean;
};

export async function runCatalogDriftDetection(
	db: DbClient,
	listUpstreamTools: ListCatalogUpstreamTools,
	options: RunCatalogDriftOptions = {},
) {
	const limit = options.limit ?? 50;
	const autoSync = options.autoSync ?? true;
	const { appCatalog, apps } = catalogTables(db);
	const reader = db;
	const catalogApps: CatalogDriftCandidate[] = await reader
		.select({
			id: appCatalog.id,
			name: appCatalog.name,
			baseUrl: appCatalog.baseUrl,
			mcpEndpointNormalized: appCatalog.mcpEndpointNormalized,
			healthStatus: appCatalog.healthStatus,
			toolSource: appCatalog.toolSource,
		})
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.status, "ENABLED"),
				isNotNull(appCatalog.mcpEndpointNormalized),
				scopedToCatalogApp(appCatalog.id, options.catalogAppId),
			),
		)
		.orderBy(
			sql`CASE WHEN ${exists(
				reader
					.select({ one: sql`1` })
					.from(apps)
					.where(
						and(eq(apps.catalogAppId, appCatalog.id), isNull(apps.sourceAppId)),
					),
			)} THEN 0 ELSE 1 END`,
			sql`CASE
				WHEN ${appCatalog.healthStatus} = 'healthy' THEN 0
				WHEN ${appCatalog.healthStatus} = 'degraded' THEN 1
				WHEN ${appCatalog.healthStatus} = 'unknown' THEN 2
				ELSE 3
			END`,
			sql`COALESCE(
				${jsonRead(db, appCatalog.mcpMetadata, ["lastScannedAt"])},
				${jsonRead(db, appCatalog.healthData, ["lastCheckedAt"])},
				'1970-01-01T00:00:00.000Z'
			)`,
			appCatalog.slug,
		)
		.limit(limit);

	const toCheck = catalogApps.filter(
		(app) =>
			app.healthStatus !== "requires_auth" ||
			shouldProjectCatalogToolsFromBaseApp(app),
	);

	let reportsSaved = 0;
	let totalDrifts = 0;
	let autoSyncs = 0;
	const failures: Array<{ catalogAppId: string; name: string; error: string }> =
		[];

	for (const catalogApp of toCheck) {
		try {
			const result = await checkUpstreamDrift(
				db,
				catalogApp.id,
				listUpstreamTools,
			);
			const hasDrift =
				result.addedTools > 0 ||
				result.removedTools > 0 ||
				result.changedTools > 0;

			if (!hasDrift) continue;

			const parts: string[] = [];
			if (result.addedTools) parts.push(`${result.addedTools} added`);
			if (result.removedTools) parts.push(`${result.removedTools} removed`);
			if (result.changedTools) parts.push(`${result.changedTools} changed`);
			const summary = `Drift detected for ${catalogApp.name}: ${parts.join(", ")}`;

			await saveDriftReport(db, {
				catalogAppId: catalogApp.id,
				catalogAppName: catalogApp.name,
				addedTools: result.addedTools,
				removedTools: result.removedTools,
				changedTools: result.changedTools,
				drifts: result.drifts,
				summary,
			});

			reportsSaved++;
			totalDrifts += result.drifts.length;

			const hasAutoSyncableDrift = result.drifts.some((drift) =>
				isAutoSyncableDrift(drift.driftType),
			);
			const upstreamUrl =
				catalogApp.mcpEndpointNormalized ?? catalogApp.baseUrl;
			if (!autoSync || !hasAutoSyncableDrift || !upstreamUrl) continue;

			const baseApps: AppMetadataRecord[] = await reader
				.select({
					id: apps.id,
					name: apps.name,
					// Raw stored JSON text; readAutoSyncPolicy parses it.
					metadata: sql<unknown>`${apps.metadata}`.as("metadata"),
				})
				.from(apps)
				.where(
					and(eq(apps.catalogAppId, catalogApp.id), isNull(apps.sourceAppId)),
				);

			for (const baseApp of baseApps) {
				const policy = readAutoSyncPolicy(baseApp.metadata);
				if (!policy.autoSync) continue;

				await syncCatalogToolsToApp(db, {
					catalogAppId: catalogApp.id,
					appId: baseApp.id,
					mcpServerUrl: upstreamUrl,
					connectionProviderId: policy.connectionProviderId,
					connectionScope: policy.connectionScope,
					dryRun: false,
					disableRemoved: true,
				});
				await resolveDriftReport(db, catalogApp.id);
				autoSyncs++;
			}
		} catch (error) {
			failures.push({
				catalogAppId: catalogApp.id,
				name: catalogApp.name,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return {
		checked: toCheck.length,
		candidates: catalogApps.length,
		reportsSaved,
		totalDrifts,
		autoSyncs,
		failures,
		summary: `Checked ${toCheck.length} catalog app(s): ${reportsSaved} drift report(s), ${totalDrifts} drift item(s), ${autoSyncs} auto-sync(s), ${failures.length} failure(s).`,
	};
}

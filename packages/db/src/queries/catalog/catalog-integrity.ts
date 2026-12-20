import { eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { CatalogToolSource } from "../../schema/catalog";
import { batchNonEmpty } from "../../utils/batch";
import {
	type CatalogIntegritySnapshot,
	getCatalogIntegritySnapshot,
} from "./catalog-integrity-snapshot";
import { backfillCatalogToolProvenance } from "./catalog-provenance-backfill";
import { catalogTables } from "./catalog-tables";
import { catalogToolSourcePolicy } from "./catalog-tool-schema-policy";
import { catalogNow } from "./clock";
import {
	extractVendorDomain,
	normalizeVendorName,
} from "./endpoint-normalization";
import type { DbClient as Database } from "../../client";

export interface CheckCatalogIntegrityOptions {
	catalogAppId?: string;
	limit?: number;
	apply?: boolean;
}

export type CatalogIntegrityIssueSeverity = "error" | "warning";

export type CatalogIntegrityIssueCode =
	| "missing_base_app"
	| "missing_mcp_endpoint"
	| "empty_tool_snapshot"
	| "tool_count_mismatch"
	| "missing_schema_provenance"
	| "missing_output_schema"
	| "missing_annotations"
	| "unresolved_drift"
	| "brokered_service_connector";

export interface CatalogIntegrityIssue {
	catalogAppId: string;
	catalogAppName: string;
	catalogAppSlug: string | null;
	toolSource: CatalogToolSource;
	code: CatalogIntegrityIssueCode;
	severity: CatalogIntegrityIssueSeverity;
	count: number;
	summary: string;
	repairAction:
		| "backfill_provenance"
		| "update_tool_count"
		| "reconcile_app"
		| "none";
}

export interface CheckCatalogIntegrityResult {
	apply: boolean;
	catalogAppId: string | null;
	checkedApps: number;
	issueCount: number;
	errorCount: number;
	warningCount: number;
	repaired: {
		provenanceRows: number;
		toolCounts: number;
	};
	issues: CatalogIntegrityIssue[];
	summary: string;
}

function buildCatalogIntegrityIssues(
	snapshot: CatalogIntegritySnapshot,
): CatalogIntegrityIssue[] {
	const issues: CatalogIntegrityIssue[] = [];

	for (const app of snapshot.apps) {
		const stats = snapshot.statsByCatalogId.get(app.id) ?? {
			activeTools: 0,
			missingProvenance: 0,
			missingOutputSchema: 0,
			missingAnnotations: 0,
		};
		const baseAppCount = snapshot.baseAppCountByCatalogId.get(app.id) ?? 0;
		const unresolvedDriftCount =
			snapshot.unresolvedDriftCountByCatalogId.get(app.id) ?? 0;
		const expectedToolCount = app.mcpToolCount ?? 0;
		const label = app.slug ?? app.name;
		const policy = catalogToolSourcePolicy(app);

		if (policy.requiresBaseApp && baseAppCount === 0) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "missing_base_app",
				severity: "error",
				count: 1,
				summary: `${label} is ${app.toolSource} but has no linked platform base app.`,
				repairAction: "reconcile_app",
			});
		}

		if (
			policy.requiresMcpEndpoint &&
			!app.mcpEndpointNormalized &&
			!app.baseUrl
		) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "missing_mcp_endpoint",
				severity: "error",
				count: 1,
				summary: `${label} is upstream_mcp but has no MCP endpoint.`,
				repairAction: "none",
			});
		}

		if (stats.activeTools === 0 && policy.emptySnapshotIsIntegrityIssue) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "empty_tool_snapshot",
				severity: "warning",
				count: 1,
				summary: `${label} has no active catalog tool snapshot rows.`,
				repairAction: "reconcile_app",
			});
		}

		if (expectedToolCount !== stats.activeTools) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "tool_count_mismatch",
				severity: "warning",
				count: Math.abs(expectedToolCount - stats.activeTools),
				summary: `${label} stores mcpToolCount=${expectedToolCount}, but ${stats.activeTools} active snapshot rows exist.`,
				repairAction: "update_tool_count",
			});
		}

		if (stats.missingProvenance > 0) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "missing_schema_provenance",
				severity: "error",
				count: stats.missingProvenance,
				summary: `${label} has ${stats.missingProvenance} active tool snapshots missing schema provenance.`,
				repairAction: "backfill_provenance",
			});
		}

		if (policy.generatedSnapshotRequiresMetadata) {
			if (stats.missingOutputSchema > 0) {
				issues.push({
					catalogAppId: app.id,
					catalogAppName: app.name,
					catalogAppSlug: app.slug,
					toolSource: app.toolSource,
					code: "missing_output_schema",
					severity: "warning",
					count: stats.missingOutputSchema,
					summary: `${label} has ${stats.missingOutputSchema} generated tool snapshots without outputSchema.`,
					repairAction: "reconcile_app",
				});
			}

			if (stats.missingAnnotations > 0) {
				issues.push({
					catalogAppId: app.id,
					catalogAppName: app.name,
					catalogAppSlug: app.slug,
					toolSource: app.toolSource,
					code: "missing_annotations",
					severity: "warning",
					count: stats.missingAnnotations,
					summary: `${label} has ${stats.missingAnnotations} generated tool snapshots without MCP annotations.`,
					repairAction: "reconcile_app",
				});
			}
		}

		if (unresolvedDriftCount > 0) {
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "unresolved_drift",
				severity: "warning",
				count: unresolvedDriftCount,
				summary: `${label} has ${unresolvedDriftCount} unresolved drift report(s).`,
				repairAction: "reconcile_app",
			});
		}

		// Store-brokered connector with no public MCP endpoint (e.g. GitHub's
		// ChatGPT SERVICE connector). These can never be installed through Tedix
		// MCP. Read-only advisory: if the vendor already has a runnable canonical
		// row it is a merge candidate; otherwise it is discovery-only evidence.
		const isBrokeredConnector =
			(app.connectorType === "SERVICE" || app.connectorType === "NATIVE") &&
			!app.mcpEndpointNormalized &&
			!app.baseUrl &&
			(app.mcpToolCount ?? 0) === 0;
		if (isBrokeredConnector) {
			const domain = extractVendorDomain(app.website);
			// Require BOTH domain AND name to match a runnable row — a shared
			// domain alone (BigQuery vs Gmail, both google.com) is not a real
			// merge target.
			const hasCanonical = domain
				? snapshot.canonicalVendorKeys.has(
						`${domain}|${normalizeVendorName(app.name)}`,
					)
				: false;
			issues.push({
				catalogAppId: app.id,
				catalogAppName: app.name,
				catalogAppSlug: app.slug,
				toolSource: app.toolSource,
				code: "brokered_service_connector",
				severity: "warning",
				count: 1,
				summary: hasCanonical
					? `${label} is a store-brokered connector with no MCP endpoint, but a runnable official row exists for its vendor — merge it in as a store listing.`
					: `${label} is a store-brokered connector with no public MCP endpoint and no runnable counterpart — keep as discovery-only listing evidence.`,
				repairAction: "none",
			});
		}
	}

	return issues;
}

export async function checkCatalogIntegrity(
	db: Database,
	options: CheckCatalogIntegrityOptions = {},
): Promise<CheckCatalogIntegrityResult> {
	const { appCatalog } = catalogTables(db);
	const apply = options.apply ?? false;
	const initialSnapshot = await getCatalogIntegritySnapshot(db, options);
	const initialIssues = buildCatalogIntegrityIssues(initialSnapshot);
	const repaired = {
		provenanceRows: 0,
		toolCounts: 0,
	};

	if (apply && initialIssues.length > 0) {
		const provenanceIssue = initialIssues.some(
			(issue) => issue.repairAction === "backfill_provenance",
		);
		if (provenanceIssue) {
			const result = await backfillCatalogToolProvenance(db, {
				catalogAppId: options.catalogAppId,
				limit: 10_000,
				dryRun: false,
			});
			repaired.provenanceRows = result.updated;
		}

		const toolCountIssues = initialIssues.filter(
			(issue) => issue.repairAction === "update_tool_count",
		);
		const toolCountWrites: BatchItem<"sqlite">[] = [];
		for (const issue of toolCountIssues) {
			const stats = initialSnapshot.statsByCatalogId.get(issue.catalogAppId);
			toolCountWrites.push(
				db
					.update(appCatalog)
					.set({
						// GROUP BY yields no row when the active snapshot is empty.
						mcpToolCount: stats?.activeTools ?? 0,
						updatedAt: catalogNow(db),
					})
					.where(eq(appCatalog.id, issue.catalogAppId)),
			);
			repaired.toolCounts++;
		}
		if (toolCountWrites.length > 0) {
			await db.batch(batchNonEmpty(toolCountWrites));
		}
	}

	const snapshot = apply
		? await getCatalogIntegritySnapshot(db, options)
		: initialSnapshot;
	const allIssues = buildCatalogIntegrityIssues(snapshot);
	const errorCount = allIssues.filter(
		(issue) => issue.severity === "error",
	).length;
	const warningCount = allIssues.length - errorCount;

	return {
		apply,
		catalogAppId: options.catalogAppId ?? null,
		checkedApps: snapshot.apps.length,
		issueCount: allIssues.length,
		errorCount,
		warningCount,
		repaired,
		issues: allIssues.slice(0, 200),
		summary: `${snapshot.apps.length} catalog app(s) checked: ${errorCount} error(s), ${warningCount} warning(s). Repaired ${repaired.provenanceRows} provenance row(s) and ${repaired.toolCounts} tool count(s).`,
	};
}

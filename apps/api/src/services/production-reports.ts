import {
	PRODUCTION_REPORT_ROW_LIMIT,
	type ProductionReportId,
	type ProductionReportRow,
} from "@tedix/api-contract/schemas/production-reports";
import type { BaseContext } from "../rpc/context";
import {
	runBillingFigureStores,
	runBillingFiguresWithheld,
} from "./production-reports-billing-figures";
import { repairCatalogLinks } from "./production-reports-catalog-links";
import { PRODUCTION_REPORTS } from "./production-reports-catalog";
import {
	cloudflareReportCredentials,
	runDurableObjectInventory,
	runTediSessionStoreCensus,
	runTediWorkspaceStoreCensus,
	runUnreadableSavedTurns,
	runWorkspaceStoreLegacyShapes,
} from "./production-reports-cloudflare";
import {
	runCmsDocsPreflight,
	runDuplicateIndexes,
	runIdentityPreflight,
	runLegacyAppMetadataShapes,
	runLeftoverTablePreflight,
	runRetentionBacklog,
	runPageReadPlans,
	runProviderExecutionTransportConstraintStatus,
	runProviderExecutionTransportPreflight,
	runUsagePageTimings,
	runUnreservedTokenCalls,
} from "./production-reports-core-store";
import { runTediRuntimeLegacyShapes } from "./production-reports-runtime";
import {
	runGatewayToolCalls,
	runStoredToolReferences,
} from "./production-reports-tool-calls";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import { productionWriteGrant } from "./production-reports-write-grants";

/** Organizations allowed to run platform reports, from a private-overlay Worker var. */
function productionReportOperatorOrganizations(
	env: BaseContext["env"],
): Set<string> {
	const raw =
		(env as { PRODUCTION_REPORT_OPERATOR_ORGS?: string })
			.PRODUCTION_REPORT_OPERATOR_ORGS ?? "";
	return new Set(
		raw
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean),
	);
}

/** Whether this organization operates the installation. */
export function isProductionReportOperator(
	env: BaseContext["env"],
	organizationId: string,
): boolean {
	return productionReportOperatorOrganizations(env).has(organizationId);
}

/** Why the report cannot run for this caller, or null when it can. */
export function productionReportUnavailableReason(
	id: ProductionReportId,
	env: BaseContext["env"],
	organizationId: string,
): string | null {
	const definition = PRODUCTION_REPORTS[id];
	if (
		definition.scope === "platform" &&
		!isProductionReportOperator(env, organizationId)
	)
		return "Platform reports run only for the installation's operator organization (PRODUCTION_REPORT_OPERATOR_ORGS).";
	if (definition.writes && !productionWriteGrant(id, env))
		return "The installation has no write grant for this report (PRODUCTION_WRITE_REPORT_GRANTS).";
	if (
		definition.postgresOnly &&
		(env as { CORE_STORE?: string }).CORE_STORE !== "postgres"
	)
		return "This report reads a Postgres core store; the installation's core store is D1.";
	if (
		definition.source === "cloudflare_api" &&
		!cloudflareReportCredentials(env)
	)
		return "The installation has no read-only Cloudflare report token (PRODUCTION_REPORT_CF_API_TOKEN) or account id.";
	if (
		(id === "provider_execution_transport_preflight" ||
			id === "provider_execution_transport_constraint") &&
		!env.CORE_HYPERDRIVE_CACHED?.connectionString
	)
		return "The installation has no read-only Postgres replica binding (CORE_HYPERDRIVE_CACHED).";
	return null;
}

const RUNNERS: Record<
	ProductionReportId,
	(input: ProductionReportRunInput) => Promise<ProductionReportRun>
> = {
	retention_backlog: runRetentionBacklog,
	legacy_tedi_runtime_shapes: runTediRuntimeLegacyShapes,
	tedi_session_store_census: runTediSessionStoreCensus,
	tedi_workspace_store_census: runTediWorkspaceStoreCensus,
	durable_object_inventory: runDurableObjectInventory,
	workspace_store_legacy_shapes: runWorkspaceStoreLegacyShapes,
	unreadable_saved_turns: runUnreadableSavedTurns,
	page_read_plans: runPageReadPlans,
	usage_page_timings: runUsagePageTimings,
	legacy_app_metadata_shapes: runLegacyAppMetadataShapes,
	unreserved_token_calls: runUnreservedTokenCalls,
	legacy_identity_preflight: runIdentityPreflight,
	legacy_cms_docs_preflight: runCmsDocsPreflight,
	billing_figure_stores: runBillingFigureStores,
	billing_figures_withheld: runBillingFiguresWithheld,
	gateway_tool_calls: runGatewayToolCalls,
	stored_tool_references: runStoredToolReferences,
	leftover_table_preflight: runLeftoverTablePreflight,
	duplicate_indexes: runDuplicateIndexes,
	provider_execution_transport_constraint:
		runProviderExecutionTransportConstraintStatus,
	provider_execution_transport_preflight:
		runProviderExecutionTransportPreflight,
	repair_catalog_links: (input) => repairCatalogLinks(input),
};

export async function runProductionReport(
	id: ProductionReportId,
	input: Omit<ProductionReportRunInput, "deadline">,
): Promise<ProductionReportRun> {
	const definition = PRODUCTION_REPORTS[id];
	const result = await RUNNERS[id]({
		...input,
		deadline: Date.now() + definition.timeLimitMs,
	});
	const truncated = result.rows.length > PRODUCTION_REPORT_ROW_LIMIT;
	return {
		...result,
		rows: result.rows.slice(0, PRODUCTION_REPORT_ROW_LIMIT),
		complete: result.complete && !truncated,
	};
}

/** The dated receipt posted on the Work Item: the report, when, and its aggregates. */
export function productionReportReceipt(input: {
	id: ProductionReportId;
	ranAt: string;
	durationMs: number;
	run: ProductionReportRun;
	cursor?: string;
}): string {
	const definition = PRODUCTION_REPORTS[input.id];
	const { cursor } = input;
	const { nextCursor } = input.run;
	const lines = [
		`Production report receipt: \`${input.id}\` (${definition.title}), ran ${input.ranAt} in ${input.durationMs} ms.`,
		`Scope ${definition.scope}; source ${definition.source}${input.run.store ? ` (${input.run.store})` : ""}; ${input.run.rows.length} row(s); ${input.run.complete ? "complete" : "incomplete"}${cursor ? `; resumed from cursor \`${cursor}\`` : ""}${nextCursor ? `; next cursor \`${nextCursor}\`` : ""}.`,
		"",
	];
	for (const row of input.run.rows) {
		const { plan, ...cells } = row as ProductionReportRow & {
			plan?: unknown;
		};
		lines.push(
			`- ${Object.entries(cells)
				.map(
					([key, value]) => `${key}=${value === null ? "null" : String(value)}`,
				)
				.join(", ")}`,
		);
		if (Array.isArray(plan))
			for (const step of plan) lines.push(`    ${String(step)}`);
	}
	const body = lines.join("\n");
	return body.length > 3_800
		? `${body.slice(0, 3_800)}\n… (truncated; the full result was returned to the caller)`
		: body;
}

import {
	PRODUCTION_REPORT_ROW_LIMIT,
	type ProductionReportId,
	type ProductionReportRow,
} from "@tedix/api-contract/schemas/production-reports";
import type { BaseContext } from "../rpc/context";
import { runOutputBodySweep } from "./output-body-sweep";
import {
	runBillingFigureStores,
	runBillingFiguresWithheld,
} from "./production-reports-billing-figures";
import { runGraphOnlyMemory } from "./production-reports-graph";
import { PRODUCTION_REPORTS } from "./production-reports-catalog";
import {
	cloudflareReportCredentials,
	runDurableObjectInventory,
	runOrganizationStoreCensus,
	runTediSessionStoreCensus,
	runWorkspaceStoreLegacyShapes,
} from "./production-reports-cloudflare";
import { runConversationOriginPreflight } from "./production-reports-conversation-origin";
import {
	runCmsDocsPreflight,
	runColumnFixPreflight,
	runDuplicateIndexes,
	runCutoverLossAccounting,
	runGraphRepairState,
	runIdentityPreflight,
	runLegacyAppMetadataShapes,
	runLegacyDisplayStates,
	runLeftoverTablePreflight,
	runLegacySkillRunFallbacks,
	runMemoryPreflight,
	runMachineHistoryPreflight,
	runOrganizationStoreCounts,
	runRetentionBacklog,
	runScorecardQueryPlan,
	runPageReadPlans,
	runUsagePageTimings,
	runSettingsPolicyPreflight,
	runUnreservedTokenCalls,
	runWorkLegacyShapes,
} from "./production-reports-core-store";
import {
	runCutoverRuntimeSchedules,
	runLegacyGuestReminders,
	runSessionEntriesUpgrade,
	runTediRuntimeLegacyShapes,
} from "./production-reports-runtime";
import {
	runGatewayToolCalls,
	runStoredToolReferences,
} from "./production-reports-tool-calls";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import { productionWriteGrant } from "./production-reports-write-grants";
import { deleteWorkCopies } from "./production-reports-work-copies";
import { runOutputEnvelopes } from "./production-reports-output-envelopes";
import { runRunRecords } from "./production-reports-run-records";
import { runResultAndExportBillingMatches } from "./production-reports-run-billing-matches";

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
	return null;
}

const RUNNERS: Record<
	ProductionReportId,
	(input: ProductionReportRunInput) => Promise<ProductionReportRun>
> = {
	retention_backlog: runRetentionBacklog,
	legacy_guest_reminder_targets: runLegacyGuestReminders,
	legacy_tedi_runtime_shapes: runTediRuntimeLegacyShapes,
	session_entries_upgrade: runSessionEntriesUpgrade,
	tedi_session_store_census: runTediSessionStoreCensus,
	migrate_nonlive_session_stores: (input) => {
		const migration = productionWriteGrant(
			"migrate_nonlive_session_stores",
			input.context.env,
		)?.migration;
		if (!migration) throw new Error("Missing approved migration counts");
		const { retired, unmatched, older, entries } = migration;
		return runTediSessionStoreCensus(input, {
			retired,
			unmatched,
			migration: { older, entries },
		});
	},
	inspect_nonlive_session_stores: (input) => {
		const expected = productionWriteGrant(
			"inspect_nonlive_session_stores",
			input.context.env,
		)?.inspection;
		if (!expected) throw new Error("Missing approved inspection counts");
		return runTediSessionStoreCensus(input, expected);
	},
	durable_object_inventory: runDurableObjectInventory,
	workspace_store_legacy_shapes: runWorkspaceStoreLegacyShapes,
	output_body_shapes: (input) => runOutputBodySweep(input, { rewrite: false }),
	rewrite_output_bodies: (input) =>
		runOutputBodySweep(input, { rewrite: true }),
	agent_scorecard_query_plan: runScorecardQueryPlan,
	page_read_plans: runPageReadPlans,
	usage_page_timings: runUsagePageTimings,
	legacy_app_metadata_shapes: runLegacyAppMetadataShapes,
	legacy_skill_run_fallbacks: runLegacySkillRunFallbacks,
	unreserved_token_calls: runUnreservedTokenCalls,
	legacy_display_states: runLegacyDisplayStates,
	work_item_legacy_shapes: runWorkLegacyShapes,
	legacy_settings_policy_preflight: runSettingsPolicyPreflight,
	legacy_column_fix_preflight: runColumnFixPreflight,
	legacy_identity_preflight: runIdentityPreflight,
	legacy_memory_preflight: runMemoryPreflight,
	legacy_cms_docs_preflight: runCmsDocsPreflight,
	machine_history_preflight: runMachineHistoryPreflight,
	organization_store_counts: runOrganizationStoreCounts,
	graph_repair_state: runGraphRepairState,
	graph_only_memory: runGraphOnlyMemory,
	organization_store_census: runOrganizationStoreCensus,
	delete_work_copies: deleteWorkCopies,
	billing_figure_stores: runBillingFigureStores,
	billing_figures_withheld: runBillingFiguresWithheld,
	run_result_and_export_billing_matches: runResultAndExportBillingMatches,
	gateway_tool_calls: runGatewayToolCalls,
	stored_tool_references: runStoredToolReferences,
	cutover_loss_accounting: runCutoverLossAccounting,
	cutover_runtime_schedules: runCutoverRuntimeSchedules,
	open_run_records: (input) => runRunRecords(input, { dryRun: true }),
	close_ended_run_records: (input) => runRunRecords(input, { dryRun: false }),
	leftover_table_preflight: runLeftoverTablePreflight,
	duplicate_indexes: runDuplicateIndexes,
	conversation_origin_preflight: runConversationOriginPreflight,
	output_access_envelope_preflight: (input) => runOutputEnvelopes(input),
	backfill_output_access_envelopes: (input) => {
		const approved = productionWriteGrant(
			"backfill_output_access_envelopes",
			input.context.env,
		)?.envelopes;
		if (!approved) throw new Error("Missing approved envelope counts");
		return runOutputEnvelopes(input, approved);
	},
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

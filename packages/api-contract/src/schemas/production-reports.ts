import * as z from "zod";

/**
 * The reviewed production report catalog. A runner names one of these; the
 * statements behind each id are checked-in code, never caller-supplied SQL.
 * Adding an id is a reviewed change to this list and to the API definitions.
 */
export const PRODUCTION_REPORT_IDS = [
	"retention_backlog",
	"legacy_guest_reminder_targets",
	"legacy_tedi_runtime_shapes",
	"session_entries_upgrade",
	"tedi_session_store_census",
	"inspect_nonlive_session_stores",
	"migrate_nonlive_session_stores",
	"workspace_store_legacy_shapes",
	"durable_object_inventory",
	"legacy_ledger_timestamps",
	"tedis_without_runtime_profile",
	"agent_scorecard_query_plan",
	"runner_usage_query_plan",
	"legacy_app_metadata_shapes",
	"legacy_skill_run_fallbacks",
	"unreserved_token_calls",
	"legacy_display_states",
	"work_item_legacy_shapes",
	"retired_plugin_tables",
	"legacy_settings_policy_preflight",
	"legacy_column_fix_preflight",
	"legacy_identity_preflight",
	"legacy_memory_preflight",
	"legacy_cms_docs_preflight",
	"organization_store_counts",
	"machine_history_preflight",
	"organization_store_census",
	"unused_table_counts",
] as const;

export const ProductionReportIdSchema = z.enum(PRODUCTION_REPORT_IDS);
export type ProductionReportId = z.infer<typeof ProductionReportIdSchema>;

/** Most rows one call returns. */
export const PRODUCTION_REPORT_ROW_LIMIT = 200;

export const ProductionReportScopeSchema = z
	.enum(["organization", "platform"])
	.describe(
		"organization: reads only the caller's organization. platform: aggregates across the installation and runs only for the installation's operator organization.",
	);

export const ProductionReportSourceSchema = z.enum([
	"core_store",
	"tedi_runtime",
	"cloudflare_api",
]);

export const ProductionReportCatalogEntrySchema = z.object({
	id: ProductionReportIdSchema,
	title: z.string(),
	description: z.string(),
	scope: ProductionReportScopeSchema,
	source: ProductionReportSourceSchema,
	rowLimit: z.number().int().positive(),
	timeLimitMs: z.number().int().positive(),
	pages: z
		.boolean()
		.describe("True when a call can stop early and return a nextCursor."),
	available: z
		.boolean()
		.describe("Whether this caller and installation can run the report now."),
	unavailableReason: z.string().nullable(),
});

// The catalog is the same for every caller. A runner may pass the Work Item
// and Attempt it will run a report for, as run_production_report takes them;
// they do not filter the list. Any other key is refused.
export const ListProductionReportsInputSchema = z.strictObject({
	workItemId: z
		.uuid()
		.optional()
		.describe(
			"Optional. The Work Item you will run a report for; the list is the same without it.",
		),
	attemptId: z
		.uuid()
		.optional()
		.describe(
			"Optional. Your Attempt on workItemId; the list is the same without it.",
		),
});

export const ListProductionReportsOutputSchema = z.object({
	reports: z.array(ProductionReportCatalogEntrySchema),
});

/** The ledger cursor encrypts a Postgres text primary key, not a UUID. */
export const LEDGER_REPORT_CURSOR_LIMIT = 4_096;
const REPORT_CURSOR_LIMIT = 512;

export const RunProductionReportInputSchema = z
	.strictObject({
		reportId: ProductionReportIdSchema.describe(
			"A report id from list_production_reports. Any other value is refused.",
		),
		workItemId: z
			.uuid()
			.describe(
				"The Work Item the report is for. Its receipt is posted there.",
			),
		attemptId: z
			.uuid()
			.describe("The caller's active admitted Attempt on workItemId."),
		cursor: z
			.string()
			.trim()
			.min(1)
			.max(LEDGER_REPORT_CURSOR_LIMIT)
			.optional()
			.describe("The nextCursor of an earlier call of the same paged report."),
	})
	.refine(
		({ reportId, cursor }) =>
			reportId === "legacy_ledger_timestamps" ||
			(cursor?.length ?? 0) <= REPORT_CURSOR_LIMIT,
		{
			path: ["cursor"],
			message: `Cursor must be at most ${REPORT_CURSOR_LIMIT} characters`,
		},
	);

const ReportCellSchema = z.union([
	z.string().max(500),
	z.number(),
	z.boolean(),
	z.null(),
	z.array(z.string().max(500)).max(200),
]);

export const ProductionReportRowSchema = z.record(z.string(), ReportCellSchema);
export type ProductionReportRow = z.infer<typeof ProductionReportRowSchema>;

export const RunProductionReportOutputSchema = z.object({
	reportId: ProductionReportIdSchema,
	scope: ProductionReportScopeSchema,
	source: ProductionReportSourceSchema,
	store: z
		.string()
		.nullable()
		.describe("The database the report read (d1 or postgres), if any."),
	ranAt: z.iso.datetime(),
	durationMs: z.number().int().nonnegative(),
	complete: z
		.boolean()
		.describe("False when the row or time limit stopped the report early."),
	nextCursor: z.string().nullable(),
	rows: z.array(ProductionReportRowSchema).max(PRODUCTION_REPORT_ROW_LIMIT),
	receipt: z.object({
		workItemId: z.uuid(),
		commentId: z.string(),
	}),
});
export type RunProductionReportOutput = z.infer<
	typeof RunProductionReportOutputSchema
>;

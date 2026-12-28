/**
 * Row shapes of the reviewed production report catalog. Each report is a
 * bounded aggregate, catalog-statistics or query-plan read: none returns a
 * stored row, none writes, and none takes SQL from its caller. The statements
 * live in the sibling report modules.
 */

export interface RetentionBacklogReportRow {
	table: string;
	store: "d1" | "postgres";
	/** "active" when a retention policy row runs on the table. */
	policy: "active" | "none";
	keepDays: number;
	/**
	 * D1: the rowid span, an upper bound on stored rows. Postgres: the
	 * planner's row estimate across the table and its partitions.
	 */
	estimatedRows: number | null;
	/** Rows older than the keep window; null when only "some" is known. */
	eligibleRows: number | null;
	/** UTC day of the oldest stored row, D1 only. */
	oldestDay: string | null;
	/** Set when this table could not be read; the other tables still report. */
	error?: "read_failed";
}

/**
 * Counts of stored app metadata still in a shape that a read path converts at
 * read time (Work 3ff56d3e). Each count decides whether that conversion can be
 * deleted: zero means no stored row needs it.
 */
export interface LegacyAppMetadataReport {
	apps: number;
	/** Apps with an aggregateApps or inactiveAggregateApps entry without appId. */
	aggregateEntriesWithoutAppId: number;
	/** Catalog base apps without a boolean mcpConfig.autoSync. */
	catalogBaseAppsWithoutAutoSync: number;
	/** OpenAPI-synced apps that still hold a top-level mcpConfig.connectionLabel. */
	openApiAppsWithConnectionLabel: number;
	appsWithConnectionLabel: number;
	/** Apps with an aggregateApps or inactiveAggregateApps entry that holds a connectionLabel. */
	appsWithLabelledAggregateEntries: number;
}

/** One legacy clean-up preflight count; the other cells are the check's named counts. */
export type LegacyCleanupPreflightRow = Record<
	string,
	string | number | boolean | null
> & {
	check: string;
	/** The earlier figure named on the Work Item, to compare with. */
	staleFigure?: number;
	/** The planner's total cost, read with EXPLAIN before the count ran. */
	planCost?: number | null;
	/** Set when this count was not read; the other counts still report. */
	error?: "read_failed" | "deadline" | "plan_cost";
};

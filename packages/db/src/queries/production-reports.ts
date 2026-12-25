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
	/** D1 text that is not JSON; Postgres jsonb cannot hold it. */
	metadataNotJson: number;
	/** The whole metadata value is a JSON string (double-encoded). */
	metadataJsonString: number;
	/** mcpConfig.scopeSync.registerPath, syncPathTemplate or syncMethod set. */
	scopeSyncLegacyKeys: number;
	blogConfigLanguage: number;
	/** Apps with an aggregateApps or inactiveAggregateApps entry without appId. */
	aggregateEntriesWithoutAppId: number;
	/** Catalog base apps without a boolean mcpConfig.autoSync. */
	catalogBaseAppsWithoutAutoSync: number;
	/** OpenAPI-synced apps that still hold a top-level mcpConfig.connectionLabel. */
	openApiAppsWithConnectionLabel: number;
	appsWithConnectionLabel: number;
	/** Apps with an aggregateApps or inactiveAggregateApps entry that holds a connectionLabel. */
	appsWithLabelledAggregateEntries: number;
	/** Sync logs labelled only by a `*-live` filesProcessed entry. */
	syncLogsWithLiveFileMarker: number;
}

/**
 * Counts of stored skill-run, scheduler, submission, harness and approval rows
 * that a fallback still reads (Work 4158787a). Each count decides whether that
 * fallback can be deleted: zero means no stored row needs it.
 */
export interface LegacySkillRunFallbacksReport {
	/** Factory workflow.ts still holding the template-v1 slot guard. */
	factoryWorkflowsWithSlotGuard: number;
	/** Runs fenced only by a REVOKED error marker, without workflow_retired_at. */
	revokedRunsWithoutRetirement: number;
	runsWithoutRevision: number;
	/** Of those, runs that are still the latest run of their skill. */
	latestRunsWithoutRevision: number;
	submissionsWithoutPhase: number;
	openSubmissionsWithoutPhase: number;
	/** Open skill_workflow submissions whose metadata has no workflowExecutionEpoch. */
	openWorkflowSubmissionsWithoutEpoch: number;
	/** Pending or approved, unconsumed owner tool approvals without target.dispatchHash. */
	ownerToolApprovalsWithoutDispatchHash: number;
	/** Pending or approved repo commit approvals without a changeFingerprint. */
	repoCommitApprovalsWithoutFingerprint: number;
	commitmentWakeCheckpointRows: number;
	cronLedgerRows: number;
	cronLedgerRowsLast24h: number;
}

/** One stored shape an old display path still handles, and how many rows hold it. */
export interface LegacyDisplayStateRow {
	path: string;
	state: string;
	rows: number;
}

export interface WorkLegacyShapeReportRow {
	/** The legacy cohort counted. */
	check: string;
	/** The sweep inventory ids whose removal waits on this count. */
	inventory: string;
	count: number | null;
	/** Set when this count could not be read; the other counts still report. */
	error?: "read_failed" | "deadline";
}

/** One table and organization of the unused plugin tables; null organization for an empty table. */
export interface RetiredPluginTableReportRow {
	table: string;
	organizationId: string | null;
	rows: number;
	/** SHA-256 over the organization's rows in id order; null when there are none. */
	sha256: string | null;
}

/** One unused table, or the leftover rows of one that stays. */
export type UnusedTableCountReportRow = {
	/** Schema-qualified when the table is outside the default schema. */
	table: string;
	/** The condition counted, or null for the whole table. */
	filter: string | null;
	/** Null when the table could not be looked up. */
	exists: boolean | null;
	/** Exact row count; null when the table does not exist or was not read. */
	rows: number | null;
	/** Set when this count could not be read; the other counts still report. */
	error?: "read_failed" | "deadline";
};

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
	/** For tightened columns: dropped, not_null, nullable or present. */
	columnState?: string;
	/** Set when this count was not read; the other counts still report. */
	error?: "read_failed" | "deadline" | "plan_cost";
};

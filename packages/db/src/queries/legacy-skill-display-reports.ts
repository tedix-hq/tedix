import {
	and,
	count,
	eq,
	isNull,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	containsText,
	jsonRead,
	jsonType,
	likeText,
} from "../core-store/pg-sql";
import {
	billingCostRollups as rollups,
	platformCronCheckpoints as checkpoints,
	runtimeSubmissions as submissions,
	skillEntries as skills,
	skillRuns as runs,
	tediApprovalRequests as approvals,
	tediArtifacts as artifacts,
	tediCallCosts as callCosts,
	tediCronExecutions as cron,
	workAttempts as attempts,
	workInteractions as interactions,
} from "../schema-pg/core";
import type {
	LegacyDisplayStateRow,
	LegacySkillRunFallbacksReport,
} from "./production-reports";

export async function readLegacySkillRunFallbacksReport(
	db: DbQueryClient,
	now: Date,
): Promise<LegacySkillRunFallbacksReport> {
	const countWhere = (condition: SQL) =>
		sql<number>`coalesce(sum(CASE WHEN ${condition} THEN 1 ELSE 0 END), 0)`.mapWith(
			Number,
		);
	const absent = (column: SQLWrapper, path: readonly string[]) =>
		sql`coalesce(${jsonType(column, path)}, 'null') = 'null'`;
	const openSubmission = sql`${submissions.status} IN ('admitted', 'running', 'reserved')`;
	const liveApproval = sql`${approvals.status} IN ('pending', 'approved')`;

	const [skillCounts] = await db
		.select({
			factoryWorkflowsWithSlotGuard: countWhere(
				containsText(
					sql`${skills.files}::text`,
					"Outside the local slot window",
				),
			).as("factory_workflows_with_slot_guard"),
		})
		.from(skills);
	const [runCounts] = await db
		.select({
			revokedRunsWithoutRetirement: countWhere(
				sql`${runs.workflowRetiredAt} IS NULL AND (${runs.error} = 'REVOKED' OR substr(${runs.error}, 1, 8) = 'REVOKED:')`,
			).as("revoked_runs_without_retirement"),
			runsWithoutRevision: countWhere(sql`${runs.skillRevision} IS NULL`).as(
				"runs_without_revision",
			),
			latestRunsWithoutRevision: countWhere(
				sql`${runs.skillRevision} IS NULL AND NOT EXISTS (SELECT 1 FROM ${runs} AS later WHERE later.skill_id = ${runs.skillId} AND later.started_at > ${runs.startedAt})`,
			).as("latest_runs_without_revision"),
		})
		.from(runs);
	const [submissionCounts] = await db
		.select({
			submissionsWithoutPhase: countWhere(sql`${submissions.phase} IS NULL`).as(
				"submissions_without_phase",
			),
			openSubmissionsWithoutPhase: countWhere(
				sql`${openSubmission} AND ${submissions.phase} IS NULL`,
			).as("open_submissions_without_phase"),
			openWorkflowSubmissionsWithoutEpoch: countWhere(
				sql`${openSubmission} AND ${submissions.sourceKind} = 'skill_workflow' AND ${absent(submissions.metadata, ["workflowExecutionEpoch"])}`,
			).as("open_workflow_submissions_without_epoch"),
		})
		.from(submissions);
	const [approvalCounts] = await db
		.select({
			ownerToolApprovalsWithoutDispatchHash: countWhere(
				sql`${liveApproval} AND ${approvals.actionType} = 'mcp.tool_call' AND ${approvals.consumedAt} IS NULL AND NOT ${absent(approvals.payload, ["target"])} AND ${absent(approvals.payload, ["target", "dispatchHash"])}`,
			).as("owner_tool_approvals_without_dispatch_hash"),
			repoCommitApprovalsWithoutFingerprint: countWhere(
				sql`${liveApproval} AND ${jsonRead(approvals.payload, ["kind"])} = 'repo_commit_write' AND ${absent(approvals.payload, ["changeFingerprint"])}`,
			).as("repo_commit_approvals_without_fingerprint"),
		})
		.from(approvals);
	const [checkpointCounts] = await db
		.select({
			commitmentWakeCheckpointRows: countWhere(
				sql`${checkpoints.scheduleId} = 'commitment-wakes'`,
			).as("commitment_wake_checkpoint_rows"),
		})
		.from(checkpoints);
	const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
	const [cronCounts] = await db
		.select({
			cronLedgerRows: sql<number>`count(*)`
				.mapWith(Number)
				.as("cron_ledger_rows"),
			cronLedgerRowsLast24h: countWhere(sql`${cron.startedAt} >= ${dayAgo}`).as(
				"cron_ledger_rows_last_24h",
			),
		})
		.from(cron);
	return {
		factoryWorkflowsWithSlotGuard:
			skillCounts?.factoryWorkflowsWithSlotGuard ?? 0,
		revokedRunsWithoutRetirement: runCounts?.revokedRunsWithoutRetirement ?? 0,
		runsWithoutRevision: runCounts?.runsWithoutRevision ?? 0,
		latestRunsWithoutRevision: runCounts?.latestRunsWithoutRevision ?? 0,
		submissionsWithoutPhase: submissionCounts?.submissionsWithoutPhase ?? 0,
		openSubmissionsWithoutPhase:
			submissionCounts?.openSubmissionsWithoutPhase ?? 0,
		openWorkflowSubmissionsWithoutEpoch:
			submissionCounts?.openWorkflowSubmissionsWithoutEpoch ?? 0,
		ownerToolApprovalsWithoutDispatchHash:
			approvalCounts?.ownerToolApprovalsWithoutDispatchHash ?? 0,
		repoCommitApprovalsWithoutFingerprint:
			approvalCounts?.repoCommitApprovalsWithoutFingerprint ?? 0,
		commitmentWakeCheckpointRows:
			checkpointCounts?.commitmentWakeCheckpointRows ?? 0,
		cronLedgerRows: cronCounts?.cronLedgerRows ?? 0,
		cronLedgerRowsLast24h: cronCounts?.cronLedgerRowsLast24h ?? 0,
	};
}

const LEGACY_DELEGATION_PREFIXES = [
	"Delegated tedi returned%",
	"Delegated tedi reported%",
	"Delegated tedi produced%",
	"Delegated tedi failed%",
];

/** Markdown a decision-capture subject can still carry when an older CLI wrote it. */
const MARKDOWN_INLINE = ["**", "`", "~~", "]("];
const MARKDOWN_LEADING = ["#%", "> %", "- %", "* %", "+ %", "[ ] %", "[x] %"];

/**
 * Counts of stored rows still in a shape only an old display path handles
 * (Work 37410d0e). Each count is one aggregate statement across every
 * organization; none returns stored text.
 */
export async function countLegacyDisplayStates(
	db: DbQueryClient,
): Promise<LegacyDisplayStateRow[]> {
	const delegationText = (column: SQL) =>
		or(...LEGACY_DELEGATION_PREFIXES.map((prefix) => likeText(column, prefix)));
	const feedSentence = jsonRead(attempts.metadata, ["feedSentence"]);
	const subject = sql`${interactions.subject}`;
	const statements: Array<{
		path: string;
		state: string;
		query: PromiseLike<Array<{ rows: number }>>;
	}> = [
		{
			path: "mcp-28",
			state:
				"attempt summary or feed sentence starts with 'Delegated tedi <verb>'",
			query: db
				.select({ rows: count() })
				.from(attempts)
				.where(
					or(
						delegationText(sql`${attempts.summary}`),
						delegationText(feedSentence),
					),
				),
		},
		{
			path: "clients-20",
			state: "decision-capture subject with Markdown markers",
			query: db
				.select({ rows: count() })
				.from(interactions)
				.where(
					and(
						eq(
							jsonRead(interactions.metadata, ["schema"]),
							"tedix.decision-capture.v1",
						),
						or(
							...MARKDOWN_INLINE.map((marker) => containsText(subject, marker)),
							...MARKDOWN_LEADING.map((pattern) => likeText(subject, pattern)),
						),
					),
				),
		},
		{
			path: "clients-21",
			state:
				"skill run without revision evidence (legacy_run_missing_revision_evidence)",
			query: db
				.select({ rows: count() })
				.from(runs)
				.where(isNull(runs.skillRevision)),
		},
		{
			path: "clients-21",
			state: "artifact without access classification (unverified_legacy)",
			query: db
				.select({ rows: count() })
				.from(artifacts)
				.where(isNull(artifacts.accessClassification)),
		},
		{
			path: "clients-21",
			state: "call cost with cost basis legacy_estimate",
			query: db
				.select({ rows: count() })
				.from(callCosts)
				.where(sql`${callCosts.costBasis} = 'legacy_estimate'`),
		},
		{
			path: "clients-21",
			state: "cost rollup with cost basis legacy_estimate",
			query: db
				.select({ rows: count() })
				.from(rollups)
				.where(eq(rollups.costBasis, "legacy_estimate")),
		},
		{
			path: "clients-21",
			state: "skill with no lifecycle state",
			query: db
				.select({ rows: count() })
				.from(skills)
				.where(isNull(skills.lifecycleState)),
		},
	];
	const results = [];
	for (const statement of statements) {
		const [row] = await statement.query;
		results.push({
			path: statement.path,
			state: statement.state,
			rows: Number(row?.rows ?? 0),
		});
	}
	return results;
}

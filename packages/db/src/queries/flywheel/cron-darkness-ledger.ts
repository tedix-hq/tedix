import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { skillRuns } from "../../schema-pg/tables/skills";
import { tediCronExecutions, tedis } from "../../schema-pg/tables/tedis";
import {
	COGNITIVE_SKILL_SLUGS,
	EXPECTED_COGNITIVE_CRONS,
} from "./cron-executions";

export interface FleetCronExecutionRow {
	tediId: string;
	orgId: string;
	tediSlug: string | null;
	cronName: string;
	/** Latest ledger stamp for this (tedi, cron). */
	startedAt: string;
	/** Oldest ledger stamp for this (tedi, cron), used to measure participation. */
	firstStartedAt: string;
	/** Status from the same row as MAX(started_at). */
	status: string;
	mechanism?: "legacy_cron" | "scheduled_skill_workflow";
}

/**
 * Latest execution stamp per (active tedi, expected cognitive cron), plus the
 * oldest stamp per (tedi, cron) as the participation-clock input. Archived/
 * standby tedis are excluded — a standby tedi is expected-quiet, not dark.
 */
export async function getFleetLatestCronExecutions(
	db: DbClient,
	options: { orgId?: string } = {},
): Promise<FleetCronExecutionRow[]> {
	const executions = db.$with("executions").as(
		db
			.select({
				tediId: sql<string>`${tediCronExecutions.tediId}`.as("tediId"),
				orgId: sql<string>`${tediCronExecutions.orgId}`.as("orgId"),
				cronName: sql<string>`${tediCronExecutions.cronName}`.as("cronName"),
				startedAt: sql<string>`${tediCronExecutions.startedAt}`.as("startedAt"),
				status: sql<string>`${tediCronExecutions.status}`.as("status"),
				mechanism: sql<FleetCronExecutionRow["mechanism"]>`'legacy_cron'`.as(
					"mechanism",
				),
			})
			.from(tediCronExecutions)
			.where(
				and(
					options.orgId !== undefined
						? eq(tediCronExecutions.orgId, options.orgId)
						: undefined,
					inArray(
						tediCronExecutions.cronName,
						EXPECTED_COGNITIVE_CRONS.map((cron) => cron.name),
					),
				),
			)
			.unionAll(
				db
					.select({
						tediId: sql<string>`${skillRuns.tediId}`.as("tediId"),
						orgId: sql<string>`${skillRuns.organizationId}`.as("orgId"),
						cronName:
							sql<string>`replace(replace(${skillRuns.skillSlug}, 'platform-', ''), '-dogfood', '')`.as(
								"cronName",
							),
						startedAt: sql<string>`${skillRuns.startedAt}`.as("startedAt"),
						status: sql<string>`CASE
						WHEN ${skillRuns.status} = 'completed' THEN 'success'
						WHEN ${skillRuns.status} IN ('failed', 'canceled') THEN 'failure'
						ELSE 'running'
					END`.as("status"),
						mechanism: sql<
							FleetCronExecutionRow["mechanism"]
						>`'scheduled_skill_workflow'`.as("mechanism"),
					})
					.from(skillRuns)
					.where(
						and(
							options.orgId !== undefined
								? eq(skillRuns.organizationId, options.orgId)
								: undefined,
							eq(skillRuns.createdBy, "schedule"),
							inArray(skillRuns.skillSlug, [...COGNITIVE_SKILL_SLUGS]),
						),
					),
			),
	);
	const firstStamps = db.$with("first_stamps").as(
		db
			.select({
				tediId: executions.tediId,
				orgId: executions.orgId,
				cronName: executions.cronName,
				firstStartedAt: sql<string>`MIN(${executions.startedAt})`.as(
					"firstStartedAt",
				),
			})
			.from(executions)
			.groupBy(executions.tediId, executions.orgId, executions.cronName),
	);
	const latest = db.$with("latest_executions").as(
		db
			.select({
				tediId: executions.tediId,
				orgId: executions.orgId,
				cronName: executions.cronName,
				startedAt: executions.startedAt,
				status: executions.status,
				mechanism: executions.mechanism,
				rank: sql<number>`row_number() OVER (PARTITION BY ${executions.tediId}, ${executions.orgId}, ${executions.cronName} ORDER BY ${executions.startedAt} DESC)`.as(
					"latestRank",
				),
			})
			.from(executions),
	);
	return db
		.with(executions, firstStamps, latest)
		.select({
			tediId: latest.tediId,
			orgId: latest.orgId,
			tediSlug: sql<string | null>`${tedis.slug}`.as("tediSlug"),
			cronName: latest.cronName,
			startedAt: latest.startedAt,
			firstStartedAt: firstStamps.firstStartedAt,
			status: latest.status,
			mechanism: latest.mechanism,
		})
		.from(latest)
		.innerJoin(
			tedis,
			and(eq(tedis.id, latest.tediId), eq(tedis.organizationId, latest.orgId)),
		)
		.innerJoin(
			firstStamps,
			and(
				eq(firstStamps.orgId, latest.orgId),
				eq(firstStamps.tediId, latest.tediId),
				eq(firstStamps.cronName, latest.cronName),
			),
		)
		.where(and(eq(latest.rank, 1), eq(tedis.runtimeState, "active")));
}

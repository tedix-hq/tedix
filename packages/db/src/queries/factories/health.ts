/**
 * A factory is a scheduled org skill (its lane). When it was built with
 * `create_factory`, a Work project's `metadata.factory` binds the lane to its
 * objective, its standing health Work Item and an optional Workspace. A
 * hand-built loop (a schedule without a bound project) is still a factory.
 *
 * A run is credited with the Work Items created in the bound project and the
 * comments written there while it ran, plus its Output revisions and successful
 * email sends. The scorecard comment on the health item is reported but does
 * not count as delivery: a run that only reports on itself delivered nothing.
 */
import { summarizeRunError } from "@tedix/api-contract/utils/run-error";
import {
	and,
	desc,
	eq,
	inArray,
	isNotNull,
	ne,
	or,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	skillEntries as d1SkillEntries,
	skillRuns as d1SkillRuns,
	skillSchedules as d1SkillSchedules,
} from "../../schema/cognitive";
import { projects as d1Projects } from "../../schema/projects";
import { tedis as d1Tedis } from "../../schema/tedis";
import {
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { workspaceOutputIndex as d1WorkspaceOutputIndex } from "../../schema/workspace-feed";
import { type FactoryBinding, readFactoryBinding } from "./binding";
import { countFactoryEmailSends } from "./email-delivery";
import {
	type FactoryHealthEntry,
	type FactoryHealthRun,
	type FactoryRunOutputs,
	factoryTimestampMs,
	factoryVerdict,
	TERMINAL_RUN_STATUSES,
} from "./verdict";

/** How far back verdicts look for activity and delivered results. */
const FACTORY_HEALTH_LOOKBACK_DAYS = 14;
/** Row caps for the windowed Work and comment reads. */
const FACTORY_DELIVERY_ROW_CAP = 2000;

const factoryTime = (db: DbQueryClient, column: SQLWrapper) =>
	coreStore(db) === "d1"
		? sql`datetime(${column})`
		: sql`date_trunc('second', ${column}::timestamptz)`;
const onOrAfter = (db: DbQueryClient, column: SQLWrapper, at: string) =>
	sql`${factoryTime(db, column)} >= ${factoryTime(db, sql`${at}`)}`;

export interface ListFactoryHealthParams {
	orgId: string;
	now: Date;
	/** Runs returned per factory (newest first). */
	runLimit: number;
	artifactBucket?: Pick<R2Bucket, "get">;
}

/** Every factory with its verdict and attributed delivery. */
export async function listFactoryHealth(
	db: DbQueryClient,
	params: ListFactoryHealthParams,
): Promise<FactoryHealthEntry[]> {
	const skillEntries = coreTable(db, d1SkillEntries);
	const skillRuns = coreTable(db, d1SkillRuns);
	const skillSchedules = coreTable(db, d1SkillSchedules);
	const workspaceOutputIndex = coreTable(db, d1WorkspaceOutputIndex);
	const projects = coreTable(db, d1Projects);
	const tedis = coreTable(db, d1Tedis);
	const workItemComments = coreTable(db, d1WorkItemComments);
	const workItems = coreTable(db, d1WorkItems);
	const bindingSlug = jsonRead(db, projects.metadata, ["factory", "slug"]);
	const bindingSkillId = jsonRead(db, projects.metadata, [
		"factory",
		"skillId",
	]);
	const { orgId, now } = params;
	const lookback = new Date(
		now.getTime() - FACTORY_HEALTH_LOOKBACK_DAYS * 86_400_000,
	).toISOString();
	const probeFlag =
		coreStore(db) === "d1"
			? sql<number>`coalesce(${jsonRead(db, skillRuns.params, ["probe"])}, 0)`
			: sql<number>`coalesce(${jsonRead(db, skillRuns.params, ["probe"], "number")}, CASE ${jsonRead(db, skillRuns.params, ["probe"], "boolean")} WHEN true THEN 1 WHEN false THEN 0 END, 0)`;
	const boundSkillIds = db
		.select({ skillId: sql<string>`${bindingSkillId}`.as("bound_skill_id") })
		.from(projects)
		.where(and(eq(projects.orgId, orgId), isNotNull(bindingSkillId)));
	const boundProjectIds = db
		.select({ id: projects.id })
		.from(projects)
		.where(and(eq(projects.orgId, orgId), isNotNull(bindingSlug)));
	const rankedRuns = db
		.select({
			id: sql<string>`${skillRuns.id}`.as("ranked_run_id"),
			skillId: sql<string>`${skillRuns.skillId}`.as("ranked_skill_id"),
			executionEpoch: skillRuns.executionEpoch,
			status: sql<string>`CASE WHEN ${skillRuns.status} = 'completed'
				AND ${jsonRead(db, skillRuns.result, ["status"])} IN ('off_slot', 'skipped')
				THEN 'skipped' ELSE ${skillRuns.status} END`.as("ranked_status"),
			startedAt: sql<string | null>`${skillRuns.startedAt}`.as(
				"ranked_started_at",
			),
			completedAt: sql<string | null>`${skillRuns.completedAt}`.as(
				"ranked_completed_at",
			),
			createdBy: sql<string | null>`${skillRuns.createdBy}`.as(
				"ranked_created_by",
			),
			probe: sql<number>`${probeFlag}`.as("ranked_probe"),
			error: sql<string | null>`substr(${skillRuns.error}, 1, 1200)`.as(
				"ranked_error",
			),
			resultSummary: sql<string | null>`substr(coalesce(
				${jsonRead(db, skillRuns.result, ["noResultReason"])},
				${jsonRead(db, skillRuns.result, ["backgroundOutcome", "summary"])},
				CASE WHEN ${coreStore(db) === "d1" ? sql`json_type(${skillRuns.result}, '$.summary') = 'text'` : sql`jsonb_typeof(${jsonRead(db, skillRuns.result, ["summary"], "json")}) = 'string'`}
					THEN ${jsonRead(db, skillRuns.result, ["summary"])} END,
				${jsonRead(db, skillRuns.result, ["report"])},
				${jsonRead(db, skillRuns.result, ["scorecard"])},
				${jsonRead(db, skillRuns.result, ["reason"])}
			), 1, 1500)`.as("ranked_result_summary"),
			rank: sql<number>`row_number() OVER (PARTITION BY ${skillRuns.skillId}, ${probeFlag} ORDER BY ${factoryTime(db, skillRuns.startedAt)} DESC, ${skillRuns.id} DESC)`.as(
				"ranked_rank",
			),
		})
		.from(skillRuns)
		.where(eq(skillRuns.organizationId, orgId))
		.as("factory_ranked_runs");
	const rankedProbes = db
		.select({
			id: sql<string>`${skillRuns.id}`.as("probe_run_id"),
			skillId: sql<string>`${skillRuns.skillId}`.as("probe_skill_id"),
			status: sql<string>`${skillRuns.status}`.as("probe_status"),
			startedAt: sql<string | null>`${skillRuns.startedAt}`.as(
				"probe_started_at",
			),
			completedAt: sql<string | null>`${skillRuns.completedAt}`.as(
				"probe_completed_at",
			),
			rank: sql<number>`row_number() OVER (PARTITION BY ${skillRuns.skillId} ORDER BY ${factoryTime(db, skillRuns.startedAt)} DESC, ${skillRuns.id} DESC)`.as(
				"probe_rank",
			),
		})
		.from(skillRuns)
		.where(and(eq(skillRuns.organizationId, orgId), eq(probeFlag, 1)))
		.as("factory_ranked_probes");

	const [
		laneRows,
		projectRows,
		tediRows,
		runRows,
		probeRows,
		workRows,
		commentRows,
		revisionRows,
	] = await db.batch([
		db
			.select({
				skillId: skillEntries.id,
				slug: skillEntries.slug,
				title: skillEntries.title,
				skillTediId: skillEntries.tediId,
				lifecycleState: skillEntries.lifecycleState,
				scheduleTediId: sql<string | null>`${skillSchedules.tediId}`.as(
					"schedule_tedi_id",
				),
				cron: skillSchedules.cron,
				enabled: skillSchedules.enabled,
				nextFireAt: skillSchedules.nextFireAt,
				lastFireAt: skillSchedules.lastFireAt,
				lastError: skillSchedules.lastError,
				scheduleCreatedAt: sql<string | null>`${skillSchedules.createdAt}`.as(
					"schedule_created_at",
				),
			})
			.from(skillEntries)
			.leftJoin(
				skillSchedules,
				and(
					eq(skillSchedules.skillId, skillEntries.id),
					eq(skillSchedules.organizationId, skillEntries.organizationId),
				),
			)
			.where(
				and(
					eq(skillEntries.organizationId, orgId),
					ne(skillEntries.lifecycleState, "archived"),
					or(
						isNotNull(skillSchedules.id),
						// bound-params: a SQL subquery, not a bound list.
						inArray(skillEntries.id, boundSkillIds),
					),
				),
			),
		db
			.select({
				id: projects.id,
				key: projects.key,
				objectiveId: projects.objectiveId,
				metadata: projects.metadata,
			})
			.from(projects)
			.where(and(eq(projects.orgId, orgId), isNotNull(bindingSlug))),
		db
			.select({
				id: tedis.id,
				label:
					sql<string>`coalesce(nullif(${tedis.displayName}, ''), ${tedis.name})`.as(
						"tedi_label",
					),
			})
			.from(tedis)
			.where(eq(tedis.organizationId, orgId)),
		db
			.select({
				id: rankedRuns.id,
				skillId: rankedRuns.skillId,
				executionEpoch: rankedRuns.executionEpoch,
				status: rankedRuns.status,
				startedAt: rankedRuns.startedAt,
				completedAt: rankedRuns.completedAt,
				createdBy: rankedRuns.createdBy,
				probe: rankedRuns.probe,
				error: rankedRuns.error,
				resultSummary: rankedRuns.resultSummary,
			})
			.from(rankedRuns)
			.where(sql`${rankedRuns.rank} <= ${params.runLimit}`),
		db
			.select({
				id: rankedProbes.id,
				skillId: rankedProbes.skillId,
				status: rankedProbes.status,
				startedAt: rankedProbes.startedAt,
				completedAt: rankedProbes.completedAt,
			})
			.from(rankedProbes)
			.where(eq(rankedProbes.rank, 1)),
		db
			.select({
				id: workItems.id,
				projectId: workItems.projectId,
				createdAt: workItems.createdAt,
			})
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, orgId),
					// bound-params: a SQL subquery, not a bound list.
					inArray(workItems.projectId, boundProjectIds),
					onOrAfter(db, workItems.createdAt, lookback),
				),
			)
			.orderBy(desc(workItems.createdAt))
			.limit(FACTORY_DELIVERY_ROW_CAP),
		db
			.select({
				id: workItemComments.id,
				workItemId: workItemComments.workItemId,
				projectId: sql<string | null>`${workItems.projectId}`.as(
					"comment_project_id",
				),
				createdAt: workItemComments.createdAt,
			})
			.from(workItemComments)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, workItemComments.orgId),
					eq(workItems.id, workItemComments.workItemId),
				),
			)
			.where(
				and(
					eq(workItemComments.orgId, orgId),
					// bound-params: a SQL subquery, not a bound list.
					inArray(workItems.projectId, boundProjectIds),
					onOrAfter(db, workItemComments.createdAt, lookback),
				),
			)
			.orderBy(desc(workItemComments.createdAt))
			.limit(FACTORY_DELIVERY_ROW_CAP),
		db
			.select({
				runId: sql<string>`${workspaceOutputIndex.skillRunId}`.as(
					"revision_run_id",
				),
				count: sql<number>`count(*)`.as("revision_count"),
			})
			.from(workspaceOutputIndex)
			.where(
				and(
					eq(workspaceOutputIndex.organizationId, orgId),
					isNotNull(workspaceOutputIndex.skillRunId),
					onOrAfter(db, workspaceOutputIndex.revisionCreatedAt, lookback),
				),
			)
			.groupBy(workspaceOutputIndex.skillRunId),
	]);

	const tediNames = new Map(tediRows.map((row) => [row.id, row.label]));
	const bindings = new Map<
		string,
		{
			projectId: string;
			projectKey: string;
			projectObjectiveId: string | null;
			binding: FactoryBinding;
		}
	>();
	for (const row of projectRows) {
		const binding = readFactoryBinding(row.metadata);
		if (binding?.skillId) {
			bindings.set(binding.skillId, {
				projectId: row.id,
				projectKey: row.key,
				projectObjectiveId: row.objectiveId,
				binding,
			});
		}
	}
	const revisions = new Map(
		revisionRows.map((row) => [row.runId, Number(row.count)]),
	);
	const probes = new Map(probeRows.map((row) => [row.skillId, row]));
	const runsBySkill = new Map<string, typeof runRows>();
	for (const run of runRows) {
		const list = runsBySkill.get(run.skillId) ?? [];
		list.push(run);
		runsBySkill.set(run.skillId, list);
	}
	const todayUtc = now.toISOString().slice(0, 10);
	const emailSends = await countFactoryEmailSends(
		db,
		laneRows.flatMap((lane) =>
			(runsBySkill.get(lane.skillId) ?? [])
				.filter(
					(run) =>
						factoryTimestampMs(run.startedAt) >= factoryTimestampMs(lookback),
				)
				.map((run) => run.id),
		),
		lookback,
		params.artifactBucket,
	);

	return laneRows
		.map((lane): FactoryHealthEntry => {
			const bound = bindings.get(lane.skillId) ?? null;
			const healthId = bound?.binding.healthWorkItemId ?? null;
			const inWindow = (at: string, start: number, end: number) => {
				const ms = factoryTimestampMs(at);
				return ms >= start && ms <= end;
			};
			const runs = (runsBySkill.get(lane.skillId) ?? [])
				.sort(
					(a, b) =>
						factoryTimestampMs(b.startedAt) - factoryTimestampMs(a.startedAt),
				)
				.map((run): FactoryHealthRun => {
					const start = factoryTimestampMs(run.startedAt);
					const end = run.completedAt
						? factoryTimestampMs(run.completedAt)
						: TERMINAL_RUN_STATUSES.has(run.status)
							? start
							: now.getTime();
					const workItemsCreated = bound
						? workRows.filter(
								(item) =>
									item.projectId === bound.projectId &&
									item.id !== healthId &&
									inWindow(item.createdAt, start, end),
							).length
						: 0;
					const projectComments = bound
						? commentRows.filter(
								(comment) =>
									comment.projectId === bound.projectId &&
									inWindow(comment.createdAt, start, end),
							)
						: [];
					const scorecards = projectComments.filter(
						(comment) => comment.workItemId === healthId,
					).length;
					const outputs: FactoryRunOutputs = {
						workItemsCreated,
						comments: projectComments.length - scorecards,
						scorecards,
						outputRevisions: revisions.get(run.id) ?? 0,
						emailSends: emailSends.get(run.id) ?? 0,
					};
					return {
						runId: run.id,
						executionEpoch: run.executionEpoch ?? 0,
						status: run.status,
						trigger: run.createdBy === "schedule" ? "schedule" : "manual",
						firedAt: run.startedAt,
						finishedAt: run.completedAt,
						error: summarizeRunError(run.error),
						outputs,
						delivered:
							outputs.workItemsCreated +
							outputs.comments +
							outputs.outputRevisions +
							outputs.emailSends,
					};
				});
			const schedule =
				lane.cron !== null && lane.nextFireAt !== null
					? {
							enabled: Boolean(lane.enabled),
							cron: lane.cron,
							nextFireAt: lane.nextFireAt,
							lastError: lane.lastError,
							createdAt: lane.scheduleCreatedAt,
						}
					: null;
			// Proof runs are visible history, but do not prove the schedule is firing.
			const proofIds = new Set(
				(runsBySkill.get(lane.skillId) ?? [])
					.filter((run) => Number(run.probe))
					.map((run) => run.id),
			);
			const regularRuns = runs.filter(
				(run) =>
					!proofIds.has(run.runId) &&
					factoryTimestampMs(run.firedAt) >= factoryTimestampMs(lookback),
			);
			const { verdict, reason } = factoryVerdict({
				now,
				lifecycleState: lane.lifecycleState,
				schedule,
				runs: regularRuns.map((run) => ({
					...run,
					resultSummary: (runsBySkill.get(lane.skillId) ?? []).find(
						(row) => row.id === run.runId,
					)?.resultSummary,
				})),
			});
			const ownerTediId = lane.scheduleTediId ?? lane.skillTediId ?? null;
			const probe = probes.get(lane.skillId);
			const lastFiredAt = regularRuns[0]?.firedAt ?? lane.lastFireAt ?? null;
			return {
				slug: bound?.binding.slug ?? lane.slug ?? lane.skillId,
				name: bound?.binding.name ?? lane.title,
				skillId: lane.skillId,
				lifecycleState: lane.lifecycleState,
				ownerTediId,
				ownerTediName: ownerTediId
					? (tediNames.get(ownerTediId) ?? null)
					: null,
				projectId: bound?.projectId ?? null,
				projectKey: bound?.projectKey ?? null,
				objectiveId:
					bound?.binding.objectiveId ?? bound?.projectObjectiveId ?? null,
				healthWorkItemId: healthId,
				workspaceId: bound?.binding.workspaceId ?? null,
				cron: lane.cron,
				scheduleEnabled: Boolean(lane.enabled),
				nextFireAt: lane.nextFireAt,
				lastFiredAt,
				scheduleError: lane.lastError,
				ranToday: regularRuns.some((run) =>
					(Number.isFinite(factoryTimestampMs(run.firedAt))
						? new Date(factoryTimestampMs(run.firedAt)).toISOString()
						: ""
					).startsWith(todayUtc),
				),
				lastProofRun: probe
					? {
							runId: probe.id,
							status: probe.status,
							firedAt: probe.startedAt,
							finishedAt: probe.completedAt,
						}
					: null,
				runs: runs.slice(0, params.runLimit),
				verdict,
				reason,
			};
		})
		.sort((a, b) => a.name.localeCompare(b.name));
}

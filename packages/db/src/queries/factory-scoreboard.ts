/**
 * Factory scoreboard: what each factory produced in the last week.
 *
 * A factory is a scheduled skill loop or a published Blueprint. Every factory
 * works through skill runs: a loop's runs are its skill's runs, and a
 * Blueprint's runs are the gadget runs dispatched in Workspaces instantiated
 * from it. Outputs and Work are credited to a factory through those runs
 * (`workspace_output_index.skill_run_id`, `skill_runs.work_item_id`), so a skill
 * shared by a loop and a Blueprint gadget is never counted twice.
 */

import { and, eq, isNotNull, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { skillEntries, skillRuns, skillSchedules } from "../schema/cognitive";
import { osBlueprints } from "../schema/os-blueprints";
import { osGadgetExecutions } from "../schema/os-gadget-executions";
import { osWorkspaces } from "../schema/os-workspaces";
import { workspaceOutputIndex } from "../schema/workspace-feed";
import { tedis } from "../schema/tedis";
import { workItems } from "../schema/work-items";

const FACTORY_WINDOW_DAYS = 7;
/** How far back "last real result" looks; it also bounds the run scan. */
const FACTORY_LAST_RESULT_DAYS = 30;

export interface FactoryScoreboardEntry {
	kind: "skill_loop" | "blueprint";
	/** Skill id for a loop, Blueprint id for a Blueprint. */
	id: string;
	name: string;
	tediId: string | null;
	tediName: string | null;
	/** The loop's cron; null for a Blueprint. */
	cron: string | null;
	runs: number;
	succeeded: number;
	lastRunAt: string | null;
	/** Outputs created or revised by this factory's runs. */
	outputs: number;
	workClosed: number;
	lastResult: {
		kind: "output" | "work_item";
		id: string;
		title: string;
		at: string;
	} | null;
	/** The loop's schedule is turned off; always false for a Blueprint. */
	paused: boolean;
	/** Successful runs but no Output or closed Work in the window; never paused. */
	idle: boolean;
}

export interface ListFactoryScoreboardParams {
	orgId: string;
	now: Date;
}

const daysBefore = (now: Date, days: number) =>
	new Date(now.getTime() - days * 86_400_000).toISOString();

/** Timestamps mix `YYYY-MM-DD HH:MM:SS` and ISO; normalize to the former (UTC). */
const normalizedTime = (db: DbQueryClient, column: SQLWrapper) =>
	coreStore(db) === "postgres"
		? sql`to_char((${column})::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`
		: sql`datetime(${column})`;
const onOrAfter = (db: DbQueryClient, column: SQLWrapper, at: string) =>
	coreStore(db) === "postgres"
		? sql`(${column})::timestamptz >= (${at})::timestamptz`
		: sql`datetime(${column}) >= datetime(${at})`;

/** The whole scoreboard in one D1 round trip. */
export async function listFactoryScoreboard(
	db: DbQueryClient,
	params: ListFactoryScoreboardParams,
): Promise<{ data: FactoryScoreboardEntry[]; since: string }> {
	const { orgId } = params;
	const since = daysBefore(params.now, FACTORY_WINDOW_DAYS);
	const lookback = daysBefore(params.now, FACTORY_LAST_RESULT_DAYS);

	const blueprintRuns = db
		.select({
			runId: sql<string>`${osGadgetExecutions.runId}`.as("bp_run_id"),
			blueprintId: sql<string>`${osWorkspaces.sourceBlueprintId}`.as(
				"bp_blueprint_id",
			),
		})
		.from(osGadgetExecutions)
		.innerJoin(
			osWorkspaces,
			and(
				eq(osWorkspaces.organizationId, osGadgetExecutions.organizationId),
				eq(osWorkspaces.id, osGadgetExecutions.workspaceId),
			),
		)
		.where(
			and(
				eq(osGadgetExecutions.organizationId, orgId),
				isNotNull(osGadgetExecutions.runId),
				isNotNull(osWorkspaces.sourceBlueprintId),
				onOrAfter(db, osGadgetExecutions.createdAt, lookback),
			),
		)
		.as("factory_blueprint_runs");
	const factoryRuns = db
		.select({
			runId: sql<string>`${skillRuns.id}`.as("factory_run_id"),
			key: sql<string>`coalesce('blueprint:' || ${blueprintRuns.blueprintId}, 'skill:' || ${skillRuns.skillId})`.as(
				"factory_key",
			),
			tediId: sql<string>`${skillRuns.tediId}`.as("factory_tedi_id"),
			status: sql<string>`${skillRuns.status}`.as("factory_run_status"),
			startedAt: sql<string | null>`${skillRuns.startedAt}`.as(
				"factory_run_started_at",
			),
			workItemId: sql<string | null>`${skillRuns.workItemId}`.as(
				"factory_run_work_item_id",
			),
		})
		.from(skillRuns)
		.leftJoin(blueprintRuns, eq(blueprintRuns.runId, skillRuns.id))
		.where(
			and(
				eq(skillRuns.organizationId, orgId),
				onOrAfter(db, skillRuns.startedAt, lookback),
			),
		)
		.as("factory_runs");

	const currentOutput = alias(
		coreTable(db, workspaceOutputIndex),
		"current_output",
	);
	const outputRanked = db
		.select({
			key: sql<string>`${factoryRuns.key}`.as("last_output_key"),
			id: sql<string>`${currentOutput.outputId}`.as("last_output_id"),
			title: sql<string>`${currentOutput.title}`.as("last_output_title"),
			at: sql<string>`${normalizedTime(db, workspaceOutputIndex.revisionCreatedAt)}`.as(
				"last_output_at",
			),
			rank: sql<number>`row_number() OVER (PARTITION BY ${factoryRuns.key} ORDER BY ${normalizedTime(db, workspaceOutputIndex.revisionCreatedAt)} DESC, ${workspaceOutputIndex.revisionId} DESC)`.as(
				"last_output_rank",
			),
		})
		.from(workspaceOutputIndex)
		.innerJoin(
			factoryRuns,
			eq(factoryRuns.runId, workspaceOutputIndex.skillRunId),
		)
		.innerJoin(
			currentOutput,
			and(
				eq(currentOutput.organizationId, workspaceOutputIndex.organizationId),
				eq(currentOutput.outputId, workspaceOutputIndex.outputId),
				eq(currentOutput.isCurrent, 1),
			),
		)
		.where(
			and(
				eq(workspaceOutputIndex.organizationId, orgId),
				onOrAfter(db, workspaceOutputIndex.revisionCreatedAt, lookback),
			),
		)
		.as("factory_last_output");
	const workRanked = db
		.select({
			key: sql<string>`${factoryRuns.key}`.as("last_work_key"),
			id: sql<string>`${workItems.id}`.as("last_work_id"),
			title: sql<string>`${workItems.title}`.as("last_work_title"),
			at: sql<string>`${normalizedTime(db, workItems.completedAt)}`.as(
				"last_work_at",
			),
			rank: sql<number>`row_number() OVER (PARTITION BY ${factoryRuns.key} ORDER BY ${normalizedTime(db, workItems.completedAt)} DESC, ${workItems.id} DESC)`.as(
				"last_work_rank",
			),
		})
		.from(workItems)
		.innerJoin(factoryRuns, eq(factoryRuns.workItemId, workItems.id))
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.disposition, "completed"),
				onOrAfter(db, workItems.completedAt, lookback),
			),
		)
		.as("factory_last_work");

	const [
		tediRows,
		scheduleRows,
		blueprintRows,
		runRows,
		outputRows,
		workRows,
		lastOutputRows,
		lastWorkRows,
	] = await db.batch([
		db
			.select({
				id: tedis.id,
				name: sql<string>`coalesce(nullif(${tedis.displayName}, ''), ${tedis.name})`.as(
					"tedi_label",
				),
			})
			.from(tedis)
			.where(eq(tedis.organizationId, orgId)),
		db
			.select({
				skillId: skillSchedules.skillId,
				tediId: skillSchedules.tediId,
				cron: skillSchedules.cron,
				enabled: skillSchedules.enabled,
				title: skillEntries.title,
			})
			.from(skillSchedules)
			.innerJoin(
				skillEntries,
				and(
					eq(skillEntries.id, skillSchedules.skillId),
					eq(skillEntries.organizationId, skillSchedules.organizationId),
				),
			)
			.where(eq(skillSchedules.organizationId, orgId)),
		db
			.select({ id: osBlueprints.id, name: osBlueprints.name })
			.from(osBlueprints)
			.where(
				and(
					eq(osBlueprints.organizationId, orgId),
					eq(osBlueprints.status, "published"),
				),
			),
		db
			.select({
				key: factoryRuns.key,
				runs: sql<number>`count(*)`.as("run_count"),
				succeeded:
					sql<number>`sum(CASE WHEN ${factoryRuns.status} = 'completed' THEN 1 ELSE 0 END)`.as(
						"run_succeeded",
					),
				tediId: sql<string | null>`max(${factoryRuns.tediId})`.as(
					"run_tedi_id",
				),
				lastRunAt: sql<
					string | null
				>`max(${normalizedTime(db, factoryRuns.startedAt)})`.as("run_last_at"),
			})
			.from(factoryRuns)
			.where(onOrAfter(db, factoryRuns.startedAt, since))
			.groupBy(factoryRuns.key),
		db
			.select({
				key: sql<string>`${factoryRuns.key}`.as("output_key"),
				count: sql<number>`count(DISTINCT ${workspaceOutputIndex.outputId})`.as(
					"output_count",
				),
			})
			.from(workspaceOutputIndex)
			.innerJoin(
				factoryRuns,
				eq(factoryRuns.runId, workspaceOutputIndex.skillRunId),
			)
			.where(
				and(
					eq(workspaceOutputIndex.organizationId, orgId),
					onOrAfter(db, workspaceOutputIndex.revisionCreatedAt, since),
				),
			)
			.groupBy(factoryRuns.key),
		db
			.select({
				key: sql<string>`${factoryRuns.key}`.as("work_key"),
				count: sql<number>`count(DISTINCT ${workItems.id})`.as("work_count"),
			})
			.from(workItems)
			.innerJoin(factoryRuns, eq(factoryRuns.workItemId, workItems.id))
			.where(
				and(
					eq(workItems.orgId, orgId),
					eq(workItems.disposition, "completed"),
					onOrAfter(db, workItems.completedAt, since),
				),
			)
			.groupBy(factoryRuns.key),
		db
			.select({
				key: outputRanked.key,
				id: outputRanked.id,
				title: outputRanked.title,
				at: outputRanked.at,
			})
			.from(outputRanked)
			.where(eq(outputRanked.rank, 1)),
		db
			.select({
				key: workRanked.key,
				id: workRanked.id,
				title: workRanked.title,
				at: workRanked.at,
			})
			.from(workRanked)
			.where(eq(workRanked.rank, 1)),
	]);

	const tediNames = new Map(tediRows.map((row) => [row.id, row.name]));
	const runs = new Map(runRows.map((row) => [row.key, row]));
	const outputs = new Map(
		outputRows.map((row) => [row.key, Number(row.count)]),
	);
	const work = new Map(workRows.map((row) => [row.key, Number(row.count)]));
	const lastOutput = new Map(lastOutputRows.map((row) => [row.key, row]));
	const lastWork = new Map(lastWorkRows.map((row) => [row.key, row]));

	const entry = (
		key: string,
		base: Pick<
			FactoryScoreboardEntry,
			"kind" | "id" | "name" | "cron" | "paused"
		> & {
			tediId: string | null;
		},
	): FactoryScoreboardEntry => {
		const run = runs.get(key);
		const tediId = base.tediId ?? run?.tediId ?? null;
		const output = lastOutput.get(key);
		const closed = lastWork.get(key);
		// Both timestamps come back normalized to `YYYY-MM-DD HH:MM:SS`, so they compare as text.
		const newest =
			output && closed
				? output.at >= closed.at
					? output
					: closed
				: (output ?? closed);
		const succeeded = Number(run?.succeeded ?? 0);
		const outputCount = outputs.get(key) ?? 0;
		const workClosed = work.get(key) ?? 0;
		return {
			...base,
			tediId,
			tediName: tediId ? (tediNames.get(tediId) ?? null) : null,
			runs: Number(run?.runs ?? 0),
			succeeded,
			lastRunAt: run?.lastRunAt ?? null,
			outputs: outputCount,
			workClosed,
			lastResult: newest
				? {
						kind: newest === output ? "output" : "work_item",
						id: newest.id,
						title: newest.title,
						at: newest.at,
					}
				: null,
			idle:
				!base.paused && succeeded > 0 && outputCount === 0 && workClosed === 0,
		};
	};

	const data = [
		...scheduleRows
			.filter((row) => row.enabled || runs.has(`skill:${row.skillId}`))
			.map((row) =>
				entry(`skill:${row.skillId}`, {
					kind: "skill_loop",
					id: row.skillId,
					name: row.title,
					cron: row.cron,
					paused: !row.enabled,
					tediId: row.tediId,
				}),
			),
		...blueprintRows.map((row) =>
			entry(`blueprint:${row.id}`, {
				kind: "blueprint",
				id: row.id,
				name: row.name,
				cron: null,
				paused: false,
				tediId: null,
			}),
		),
	].sort(
		(a, b) =>
			(a.tediName ?? "￿").localeCompare(b.tediName ?? "￿") ||
			a.name.localeCompare(b.name),
	);
	return { data, since };
}

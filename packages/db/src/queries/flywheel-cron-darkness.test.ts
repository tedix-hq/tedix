import { sql } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { booleanValue } from "../core-store/dialect";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	type DarkCognitiveCron,
	findDarkCognitiveCrons,
	findDarkCognitiveCronsFromLedger,
} from "./flywheel/cron-darkness";
import { upsertCronDarknessWorkItems } from "./flywheel/cron-darkness-alerts";
import {
	buildCronFlywheelHealth,
	getCronExecutionCounts,
	getGovernedLearningScheduleStates,
	getLatestCronExecutions,
} from "./flywheel/cron-executions";

const ORG = "org-1";
const TEDI = "tedi-1";
const NOW = Date.parse("2026-07-16T12:00:00.000Z");
const hoursAgo = (hours: number) =>
	new Date(NOW - hours * 60 * 60 * 1000).toISOString();

async function fixture() {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'Example', 'example'), ('org-other', 'Other', 'other');
	`);
	return { db, engine };
}

it("uses latest stamps for darkness and first stamps for participation on active tedis", async () => {
	const { db, engine } = await fixture();
	const insertTedi = `INSERT INTO tedis (id, organization_id, name, slug, runtime_state, runtime_overrides)
		 VALUES ($1, $2, $1, $1, $3, $4)`;
	const policy = JSON.stringify({
		cronPolicy: {
			cronTemplates: [
				"brain-reflection",
				"objective-review",
				"knowledge-freshness",
				"skill-development",
			].map((name) => ({ name, schedule: "0 9 * * *", message: "Review" })),
		},
	});
	await engine.query(insertTedi, [TEDI, ORG, "active", policy]);
	await engine.query(insertTedi, ["archived-tedi", ORG, "archived", policy]);

	const insertExecution = `INSERT INTO tedi_cron_executions
		 (id, tedi_id, org_id, cron_name, fire_key, status, started_at, created_at)
		 VALUES ($1, $2, $3, $4, $1, $5, $6, $6)`;
	await engine.query(insertExecution, [
		"old-brain",
		TEDI,
		ORG,
		"brain-reflection",
		"failure",
		hoursAgo(480),
	]);
	await engine.query(insertExecution, [
		"new-brain",
		TEDI,
		ORG,
		"brain-reflection",
		"success",
		hoursAgo(4),
	]);
	await engine.query(insertExecution, [
		"old-objective",
		TEDI,
		ORG,
		"objective-review",
		"failure",
		hoursAgo(100),
	]);
	await engine.query(insertExecution, [
		"old-knowledge",
		TEDI,
		ORG,
		"knowledge-freshness",
		"success",
		hoursAgo(100),
	]);
	await engine.query(insertExecution, [
		"new-knowledge",
		TEDI,
		ORG,
		"knowledge-freshness",
		"failure",
		hoursAgo(40),
	]);
	await engine.query(insertExecution, [
		"archived",
		"archived-tedi",
		ORG,
		"brain-reflection",
		"failure",
		hoursAgo(500),
	]);

	// The newer scheduled run wins over the old legacy stamp and is exactly at
	// objective-review's six-hour grace boundary.
	await engine.query(
		`
		INSERT INTO skill_entries (id, organization_id, slug, title, content)
			VALUES ('skill', $1, 'platform-objective-review-dogfood', 'Objective review', 'Fixture');
	`,
		[ORG],
	);
	await engine.query(
		`
		INSERT INTO skill_runs
			(id, organization_id, tedi_id, skill_slug, status, started_at, created_by, skill_id, workflow_instance_id, runtime_environment)
		VALUES ('scheduled', $1, $2, 'platform-objective-review-dogfood', 'completed', $3, 'schedule', 'skill', 'workflow', 'production')
	`,
		[ORG, TEDI, hoursAgo(6)],
	);

	const findings = await findDarkCognitiveCrons(db, { now: NOW });

	expect(
		findings.toSorted((a, b) => a.cronName.localeCompare(b.cronName)),
	).toEqual([
		expect.objectContaining({
			tediId: TEDI,
			cronName: "knowledge-freshness",
			lastStartedAt: hoursAgo(40),
			lastStatus: "failure",
			hoursSinceLastExecution: 40,
		}),
		expect.objectContaining({
			tediId: TEDI,
			cronName: "skill-development",
			lastStartedAt: null,
			lastStatus: null,
			hoursSinceLastExecution: 480,
		}),
	]);
});

it("gives never-stamped crons their grace period on a fresh tedi", () => {
	const startedAt = hoursAgo(2);
	expect(
		findDarkCognitiveCronsFromLedger(
			[
				{
					tediId: TEDI,
					orgId: ORG,
					tediSlug: null,
					cronName: "objective-review",
					startedAt,
					firstStartedAt: startedAt,
					status: "success",
				},
			],
			NOW,
		),
	).toEqual([]);
});

it("refreshes one alert as darkness changes and leaves it closed after resolution", async () => {
	const { db, engine } = await fixture();
	const finding: DarkCognitiveCron = {
		tediId: TEDI,
		orgId: ORG,
		tediSlug: "cto",
		cronName: "brain-reflection",
		expectedIntervalHours: 8,
		expectedCronCount: 6,
		lastStartedAt: hoursAgo(13),
		lastStatus: "failure",
		hoursSinceLastExecution: 13,
	};
	const alerts = async () =>
		(
			await engine.query(
				"SELECT id, disposition, description FROM work_items WHERE org_id = $1",
				[ORG],
			)
		).rows;

	await upsertCronDarknessWorkItems(db, [finding], hoursAgo(0));
	const [created] = await alerts();
	const alertId = created?.id;
	if (typeof alertId !== "string")
		throw new Error("Expected a persisted alert ID");

	await upsertCronDarknessWorkItems(
		db,
		[
			{ ...finding, hoursSinceLastExecution: 37 },
			{
				...finding,
				cronName: "objective-review",
				expectedIntervalHours: 4,
				lastStartedAt: hoursAgo(-14),
				hoursSinceLastExecution: 10,
			},
		],
		hoursAgo(-24),
	);
	expect(await alerts()).toEqual([
		expect.objectContaining({
			id: alertId,
			disposition: "proposed",
			description: expect.stringMatching(/dark for 37h[\s\S]*objective-review/),
		}),
	]);

	await engine.query(
		"UPDATE work_items SET disposition = 'completed' WHERE id = $1",
		[alertId],
	);
	await upsertCronDarknessWorkItems(
		db,
		[{ ...finding, hoursSinceLastExecution: 61 }],
		hoursAgo(-48),
	);
	expect(await alerts()).toEqual([
		expect.objectContaining({ id: alertId, disposition: "completed" }),
	]);
});

async function summaryDb(store: "d1" | "postgres") {
	if (store === "postgres") return (await fixture()).db;
	const sqlite = createMigratedSqlite();
	onTestFinished(() => sqlite.close());
	sqlite.exec(`INSERT INTO organizations (id, name, slug) VALUES
		('org-1', 'Example', 'example'), ('org-other', 'Other', 'other')`);
	return createDbClient(createD1Facade(sqlite));
}

it.each(["d1", "postgres"] as const)(
	"selects latest scoped cron executions, counts and schedules on %s",
	async (store) => {
		const db = await summaryDb(store);
		const access = { tediId: TEDI, orgId: ORG };
		const enabled = booleanValue(db, true);

		await db.run(sql`INSERT INTO tedis (id, organization_id, name, slug) VALUES
			(${TEDI}, ${ORG}, 'Example', 'example'), ('tedi-other', ${ORG}, 'Peer', 'peer')`);
		await db.run(sql`INSERT INTO skill_entries (id, organization_id, slug, title, content) VALUES
			('sk-1', ${ORG}, 'platform-objective-review-dogfood', 'Objective review', 'Fixture'),
			('sk-2', 'org-other', 'platform-growth-snapshot-dogfood', 'Growth snapshot', 'Fixture'),
			('sk-3', ${ORG}, 'platform-growth-snapshot-dogfood', 'Growth snapshot', 'Fixture')`);

		await db.run(
			sql`INSERT INTO tedi_cron_executions (id, tedi_id, org_id, cron_name, run_id, status, started_at, finished_at, fire_key)
			 VALUES
			 ('leg-1', ${TEDI}, ${ORG}, 'brain-reflection', 'run-old', 'failure', ${hoursAgo(30)}, ${hoursAgo(29)}, 'leg-1'),
			 ('leg-2', ${TEDI}, ${ORG}, 'brain-reflection', 'run-new', 'success', ${hoursAgo(2)}, ${hoursAgo(1)}, 'leg-2'),
			 ('leg-3', ${TEDI}, ${ORG}, 'objective-review', 'run-obj-legacy', 'success', ${hoursAgo(5)}, ${hoursAgo(4)}, 'leg-3'),
			 ('leg-foreign-org', ${TEDI}, 'org-other', 'brain-reflection', 'run-foreign-org', 'failure', ${hoursAgo(0.1)}, ${hoursAgo(0.05)}, 'leg-foreign-org'),
			 ('leg-foreign-tedi', 'tedi-other', ${ORG}, 'brain-reflection', 'run-foreign-tedi', 'failure', ${hoursAgo(0.1)}, ${hoursAgo(0.05)}, 'leg-foreign-tedi')`,
		);
		await db.run(
			sql`INSERT INTO skill_runs (id, organization_id, tedi_id, skill_slug, status, started_at, completed_at, created_by, skill_id, workflow_instance_id, runtime_environment)
			 VALUES
			 ('sr-obj-new', ${ORG}, ${TEDI}, 'platform-objective-review-dogfood', 'failed', ${hoursAgo(1)}, ${hoursAgo(0.5)}, 'schedule', 'sk-1', 'sr-obj-new', 'test'),
			 ('sr-growth-null', ${ORG}, ${TEDI}, 'platform-growth-snapshot-dogfood', 'running', NULL, NULL, 'schedule', 'sk-3', 'sr-growth-null', 'test'),
			 ('sr-growth-real', ${ORG}, ${TEDI}, 'platform-growth-snapshot-dogfood', 'completed', ${hoursAgo(30)}, ${hoursAgo(29)}, 'schedule', 'sk-3', 'sr-growth-real', 'test'),
			 ('sr-foreign-org', 'org-other', ${TEDI}, 'platform-growth-snapshot-dogfood', 'failed', ${hoursAgo(0.1)}, ${hoursAgo(0.05)}, 'schedule', 'sk-2', 'sr-foreign-org', 'test'),
			 ('sr-foreign-tedi', ${ORG}, 'tedi-other', 'platform-growth-snapshot-dogfood', 'failed', ${hoursAgo(0.1)}, ${hoursAgo(0.05)}, 'schedule', 'sk-3', 'sr-foreign-tedi', 'test')`,
		);
		await db.run(
			sql`INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, enabled, cron, params, next_fire_at) VALUES
			 ('sch-1', ${ORG}, 'sk-1', ${TEDI}, ${enabled}, '0 9 * * *', '{}', ${hoursAgo(-1)}),
			 ('sch-2', 'org-other', 'sk-2', ${TEDI}, ${enabled}, '0 9 * * *', '{}', ${hoursAgo(-1)})`,
		);

		const [latest, counts, schedules] = await Promise.all([
			getLatestCronExecutions(db, access),
			getCronExecutionCounts(db, access, hoursAgo(24)),
			getGovernedLearningScheduleStates(db, access),
		]);

		expect(
			latest.toSorted((a, b) => a.cronName.localeCompare(b.cronName)),
		).toEqual([
			{
				cronName: "brain-reflection",
				status: "success",
				startedAt: hoursAgo(2),
				finishedAt: hoursAgo(1),
				mechanism: "legacy_cron",
				runId: "run-new",
			},
			{
				cronName: "growth-snapshot",
				status: "success",
				startedAt: hoursAgo(30),
				finishedAt: hoursAgo(29),
				mechanism: "scheduled_skill_workflow",
				runId: "sr-growth-real",
			},
			{
				cronName: "objective-review",
				status: "failure",
				startedAt: hoursAgo(1),
				finishedAt: hoursAgo(0.5),
				mechanism: "scheduled_skill_workflow",
				runId: "sr-obj-new",
			},
		]);
		expect(
			counts.toSorted((a, b) => a.cronName.localeCompare(b.cronName)),
		).toEqual([
			{ cronName: "brain-reflection", cnt: 1 },
			{ cronName: "objective-review", cnt: 2 },
		]);
		expect(schedules).toEqual([
			expect.objectContaining({
				cronName: "objective-review",
				enabled: store === "d1" ? 1 : true,
			}),
		]);

		const health = buildCronFlywheelHealth(
			latest,
			counts,
			NOW,
			schedules,
			new Set(["growth-snapshot"]),
		);
		expect(health.find((row) => row.name === "growth-snapshot")).toMatchObject({
			state: "healthy",
			executionsLast24h: 0,
		});
		expect(health.find((row) => row.name === "objective-review")?.state).toBe(
			"disabled",
		);
	},
);

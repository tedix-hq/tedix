import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { booleanValue } from "../core-store/dialect";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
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

function migratedD1() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	return { sqlite, db: createDbClient(createD1Facade(sqlite)) };
}

it("uses latest stamps for darkness and first stamps for participation on active tedis", async () => {
	const { db, sqlite } = migratedD1();
	const insertTedi = sqlite.prepare(
		`INSERT INTO tedis (id, organization_id, name, slug, runtime_state, runtime_overrides)
		 VALUES (?1, ?2, ?1, ?1, ?3, ?4)`,
	);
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
	insertTedi.run(TEDI, ORG, "active", policy);
	insertTedi.run("archived-tedi", ORG, "archived", policy);

	const insertExecution = sqlite.prepare(
		`INSERT INTO tedi_cron_executions
		 (id, tedi_id, org_id, cron_name, fire_key, status, started_at, created_at)
		 VALUES (?1, ?2, ?3, ?4, ?1, ?5, ?6, ?6)`,
	);
	insertExecution.run(
		"old-brain",
		TEDI,
		ORG,
		"brain-reflection",
		"failure",
		hoursAgo(480),
	);
	insertExecution.run(
		"new-brain",
		TEDI,
		ORG,
		"brain-reflection",
		"success",
		hoursAgo(4),
	);
	insertExecution.run(
		"old-objective",
		TEDI,
		ORG,
		"objective-review",
		"failure",
		hoursAgo(100),
	);
	insertExecution.run(
		"old-knowledge",
		TEDI,
		ORG,
		"knowledge-freshness",
		"success",
		hoursAgo(100),
	);
	insertExecution.run(
		"new-knowledge",
		TEDI,
		ORG,
		"knowledge-freshness",
		"failure",
		hoursAgo(40),
	);
	insertExecution.run(
		"archived",
		"archived-tedi",
		ORG,
		"brain-reflection",
		"failure",
		hoursAgo(500),
	);

	// The newer scheduled run wins over the old legacy stamp and is exactly at
	// objective-review's six-hour grace boundary.
	sqlite
		.prepare(
			`INSERT INTO skill_runs
			 (id, organization_id, tedi_id, skill_slug, status, started_at, created_by, skill_id, workflow_instance_id, runtime_environment)
			 VALUES ('scheduled', ?, ?, 'platform-objective-review-dogfood', 'completed', ?, 'schedule', 'skill', 'workflow', 'production')`,
		)
		.run(ORG, TEDI, hoursAgo(6));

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
	const { db, sqlite } = migratedD1();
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
	const alerts = sqlite.prepare(
		`SELECT id, disposition, description FROM work_items WHERE org_id = ?`,
	);

	await upsertCronDarknessWorkItems(db, [finding], hoursAgo(0));
	const [created] = alerts.all(ORG);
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
	expect(alerts.all(ORG)).toEqual([
		expect.objectContaining({
			id: alertId,
			disposition: "proposed",
			description: expect.stringMatching(/dark for 37h[\s\S]*objective-review/),
		}),
	]);

	sqlite
		.prepare("UPDATE work_items SET disposition = 'completed' WHERE id = ?")
		.run(alertId);
	await upsertCronDarknessWorkItems(
		db,
		[{ ...finding, hoursSinceLastExecution: 61 }],
		hoursAgo(-48),
	);
	expect(alerts.all(ORG)).toEqual([
		expect.objectContaining({ id: alertId, disposition: "completed" }),
	]);
});

function summarySchema(store: "d1" | "pglite") {
	return `
		CREATE TABLE skill_entries (
			id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, slug TEXT
		);
		CREATE TABLE skill_schedules (
			id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, skill_id TEXT NOT NULL,
			tedi_id TEXT NOT NULL, enabled ${store === "d1" ? "INTEGER" : "BOOLEAN"} NOT NULL,
			last_budget_blocked_at TEXT, last_budget_blocked_reason TEXT,
			last_budget_reset_at TEXT, last_budget_admission_class TEXT
		);
		CREATE TABLE tedi_cron_executions (
			id TEXT PRIMARY KEY, tedi_id TEXT NOT NULL, org_id TEXT NOT NULL,
			cron_name TEXT NOT NULL, run_id TEXT, status TEXT NOT NULL,
			started_at TEXT NOT NULL, finished_at TEXT
		);
		CREATE TABLE skill_runs (
			id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, tedi_id TEXT NOT NULL,
			skill_slug TEXT, status TEXT NOT NULL, started_at TEXT, completed_at TEXT,
			created_by TEXT
		);
	`;
}

async function summaryDb(store: "d1" | "pglite") {
	if (store === "d1") {
		const sqlite = new DatabaseSync(":memory:");
		onTestFinished(() => sqlite.close());
		sqlite.exec(summarySchema(store));
		return createDbClient(createD1Facade(sqlite));
	}
	const fixture = await createPGliteFacade();
	onTestFinished(fixture.close);
	await fixture.engine.exec(summarySchema(store));
	return fixture.db;
}

it.each(["d1", "pglite"] as const)(
	"selects latest scoped cron executions, counts and schedules on %s",
	async (store) => {
		const db = await summaryDb(store);
		const access = { tediId: TEDI, orgId: ORG };
		const enabled = booleanValue(db, true);

		await db.run(
			sql`INSERT INTO tedi_cron_executions (id, tedi_id, org_id, cron_name, run_id, status, started_at, finished_at)
			 VALUES
			 ('leg-1', ${TEDI}, ${ORG}, 'brain-reflection', 'run-old', 'failure', ${hoursAgo(30)}, ${hoursAgo(29)}),
			 ('leg-2', ${TEDI}, ${ORG}, 'brain-reflection', 'run-new', 'success', ${hoursAgo(2)}, ${hoursAgo(1)}),
			 ('leg-3', ${TEDI}, ${ORG}, 'objective-review', 'run-obj-legacy', 'success', ${hoursAgo(5)}, ${hoursAgo(4)}),
			 ('leg-foreign-org', ${TEDI}, 'org-other', 'brain-reflection', 'run-foreign-org', 'failure', ${hoursAgo(0.1)}, ${hoursAgo(0.05)}),
			 ('leg-foreign-tedi', 'tedi-other', ${ORG}, 'brain-reflection', 'run-foreign-tedi', 'failure', ${hoursAgo(0.1)}, ${hoursAgo(0.05)})`,
		);
		await db.run(
			sql`INSERT INTO skill_runs (id, organization_id, tedi_id, skill_slug, status, started_at, completed_at, created_by)
			 VALUES
			 ('sr-obj-new', ${ORG}, ${TEDI}, 'platform-objective-review-dogfood', 'failed', ${hoursAgo(1)}, ${hoursAgo(0.5)}, 'schedule'),
			 ('sr-growth-null', ${ORG}, ${TEDI}, 'platform-growth-snapshot-dogfood', 'running', NULL, NULL, 'schedule'),
			 ('sr-growth-real', ${ORG}, ${TEDI}, 'platform-growth-snapshot-dogfood', 'completed', ${hoursAgo(30)}, ${hoursAgo(29)}, 'schedule'),
			 ('sr-foreign-org', 'org-other', ${TEDI}, 'platform-growth-snapshot-dogfood', 'failed', ${hoursAgo(0.1)}, ${hoursAgo(0.05)}, 'schedule'),
			 ('sr-foreign-tedi', ${ORG}, 'tedi-other', 'platform-growth-snapshot-dogfood', 'failed', ${hoursAgo(0.1)}, ${hoursAgo(0.05)}, 'schedule')`,
		);
		await db.run(
			sql`INSERT INTO skill_entries (id, organization_id, slug) VALUES
			 ('sk-1', ${ORG}, 'platform-objective-review-dogfood'),
			 ('sk-2', 'org-other', 'platform-growth-snapshot-dogfood')`,
		);
		await db.run(
			sql`INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, enabled) VALUES
			 ('sch-1', ${ORG}, 'sk-1', ${TEDI}, ${enabled}),
			 ('sch-2', 'org-other', 'sk-2', ${TEDI}, ${enabled})`,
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

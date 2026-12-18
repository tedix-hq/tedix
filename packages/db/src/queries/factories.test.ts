import { readMigrationFiles } from "drizzle-orm/migrator";
import { fileURLToPath } from "node:url";
import { coreTable } from "../core-store/client";
import { createPGliteFacade } from "../test/pglite-facade";
import { skillEntries, skillRuns, skillSchedules } from "../schema/cognitive";
import { projects } from "../schema/projects";
import { workItems } from "../schema/work-items";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	loadFactoryBuildState,
	renewFactoryHealthPurpose,
	resolveFactoryRunContext,
} from "./factories/build-state";
import { listFactoryHealth } from "./factories/health";
import { factoryVerdict } from "./factories/verdict";

const ORG = "org-1";
const NOW = new Date("2026-10-15T12:00:00.000Z");

function binding(slug: string, skillId: string, health: string) {
	return JSON.stringify({
		factory: {
			slug,
			name: slug,
			skillId,
			objectiveId: `obj-${slug}`,
			healthWorkItemId: health,
			workspaceId: null,
			template: "report",
			cadence: "daily",
			maxProposals: 3,
		},
	});
}

function seed() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`
		INSERT INTO tedis (id, organization_id, name, slug, display_name) VALUES ('tedi-nova', '${ORG}', 'nova', 'nova', 'Nova');
		INSERT INTO skill_entries (id, organization_id, tedi_id, title, slug, lifecycle_state, revision, created_at, content) VALUES
			('sk-docs', '${ORG}', 'tedi-nova', 'Docs factory', 'docs', 'active', 2, '2026-10-01', ''),
			('sk-radar', '${ORG}', 'tedi-nova', 'Radar factory', 'radar', 'active', 1, '2026-10-01', ''),
			('sk-qa', '${ORG}', 'tedi-nova', 'QA factory', 'qa', 'active', 1, '2026-10-01', ''),
			('sk-new', '${ORG}', 'tedi-nova', 'New factory', 'new', 'draft', 1, '2026-10-15', ''),
			('sk-plain', '${ORG}', 'tedi-nova', 'Unscheduled skill', 'plain', 'active', 1, '2026-10-01', '');
		INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, enabled, next_fire_at, last_fire_at, last_error, created_at, params) VALUES
			('s-docs', '${ORG}', 'sk-docs', 'tedi-nova', '17 6 * * *', 1, '2026-10-16T06:17:00.000Z', '2026-10-15T06:17:00.000Z', NULL, '2026-10-01', '{}'),
			('s-radar', '${ORG}', 'sk-radar', 'tedi-nova', '43 5 * * *', 1, '2026-10-16T05:43:00.000Z', '2026-10-15T05:43:00.000Z', NULL, '2026-10-01', '{}'),
			('s-qa', '${ORG}', 'sk-qa', 'tedi-nova', '11 4 * * *', 1, '2026-10-16T04:11:00.000Z', '2026-10-15T04:11:00.000Z', NULL, '2026-10-01', '{}');
		INSERT INTO projects (id, org_id, key, name, objective_id, metadata, created_at) VALUES
			('p-docs', '${ORG}', 'DOCS', 'Docs', 'obj-docs', '${binding("docs", "sk-docs", "wi-docs-health")}', '2026-10-01'),
			('p-radar', '${ORG}', 'RADAR', 'Radar', 'obj-radar', '${binding("radar", "sk-radar", "wi-radar-health")}', '2026-10-01'),
			('p-new', '${ORG}', 'NEW', 'New', 'obj-new', '${binding("new", "sk-new", "wi-new-health")}', '2026-10-15'),
			('p-other', '${ORG}', 'OTHER', 'Other', NULL, '{}', '2026-10-01');
		INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, status, params, error, started_at, completed_at, created_by, workflow_instance_id, runtime_environment) VALUES
			('r-docs-1', '${ORG}', 'sk-docs', 'tedi-nova', 'completed', '{}', NULL, '2026-10-15 06:17:05', '2026-10-15 06:25:00', 'schedule', 'r-docs-1', 'production'),
			('r-docs-0', '${ORG}', 'sk-docs', 'tedi-nova', 'completed', '{}', NULL, '2026-10-14 06:17:05', '2026-10-14 06:25:00', 'schedule', 'r-docs-0', 'production'),
			('r-docs-probe', '${ORG}', 'sk-docs', 'tedi-nova', 'completed', '{"probe":true}', NULL, '2026-10-01 09:00:00', '2026-10-01 09:01:00', 'user-1', 'r-docs-probe', 'production'),
			('r-radar-1', '${ORG}', 'sk-radar', 'tedi-nova', 'completed', '{}', NULL, '2026-10-15 05:43:05', '2026-10-15 05:50:00', 'schedule', 'r-radar-1', 'production'),
			('r-qa-1', '${ORG}', 'sk-qa', 'tedi-nova', 'failed', '{}', 'tool error: MCP_TARGET_UNRESOLVED', '2026-10-15 04:11:05', '2026-10-15 04:12:00', 'schedule', 'r-qa-1', 'production'),
			('r-qa-0', '${ORG}', 'sk-qa', 'tedi-nova', 'completed', '{}', NULL, '2026-10-14 04:11:05', '2026-10-14 04:12:00', 'schedule', 'r-qa-0', 'production');
		INSERT INTO work_items (id, org_id, project_id, source_intent_id, created_at, title, admission_spec_revision) VALUES
			('wi-docs-health', '${ORG}', 'p-docs', 'factory:docs:health', '2026-10-01T00:00:00.000Z', 'Docs health', 'r1'),
			('wi-radar-health', '${ORG}', 'p-radar', 'factory:radar:health', '2026-10-01T00:00:00.000Z', 'Radar health', 'r1'),
			('wi-docs-a', '${ORG}', 'p-docs', NULL, '2026-10-15T06:20:00.000Z', 'Docs A', 'r1'),
			('wi-docs-b', '${ORG}', 'p-docs', NULL, '2026-10-15T06:21:00.000Z', 'Docs B', 'r1'),
			('wi-docs-late', '${ORG}', 'p-docs', NULL, '2026-10-15T09:00:00.000Z', 'Docs late', 'r1'),
			('wi-other', '${ORG}', 'p-other', NULL, '2026-10-15T05:45:00.000Z', 'Other', 'r1');
		INSERT INTO work_item_comments (id, work_item_id, org_id, created_at, author_type, body) VALUES
			('c-docs-score', 'wi-docs-health', '${ORG}', '2026-10-15T06:24:00.000Z', 'tedi', 'Score'),
			('c-radar-score', 'wi-radar-health', '${ORG}', '2026-10-15T05:49:00.000Z', 'tedi', 'Score'),
			('c-other', 'wi-other', '${ORG}', '2026-10-15T05:46:00.000Z', 'tedi', 'Score');
		INSERT INTO workspace_output_index (revision_id, organization_id, skill_run_id, revision_created_at, is_current, id, workspace_id, output_id, revision, output_kind, title, status, output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id, updated_at) VALUES
			('rev-1', '${ORG}', 'r-docs-0', '2026-10-14 06:20:00', 0, 'i1', 'ws', 'out-1', 1, 'doc', 'Out', 'active', 'user', 'u', '2026-10-14', 'user', 'u', '2026-10-14'),
			('rev-2', '${ORG}', 'r-docs-0', '2026-10-14 06:21:00', 1, 'i2', 'ws', 'out-1', 2, 'doc', 'Out', 'active', 'user', 'u', '2026-10-14', 'user', 'u', '2026-10-14'),
			('foreign', 'org-other', 'r-docs-0', '2026-10-14 06:22:00', 1, 'i3', 'ws', 'out-f', 1, 'doc', 'Out', 'active', 'user', 'u', '2026-10-14', 'user', 'u', '2026-10-14'),
			('old', '${ORG}', 'r-docs-0', '2026-09-01 06:22:00', 0, 'i4', 'ws', 'out-old', 1, 'doc', 'Out', 'active', 'user', 'u', '2026-09-01', 'user', 'u', '2026-09-01');
	`);
	return createDbClient(createD1Facade(sqlite));
}

it("repairs the bound health item's missing purpose once across scheduled runs", async () => {
	const db = seed();
	await db.run(sql`INSERT INTO tedi_objectives (id, org_id, accountable_owner_type, accountable_owner_id, title, created_at)
		VALUES ('obj-docs', ${ORG}, 'tedi', 'tedi-nova', 'Docs', ${NOW.toISOString()})`);
	await db.run(
		sql`UPDATE work_items SET objective_id = 'obj-docs' WHERE id = 'wi-docs-health'`,
	);
	const params = {
		orgId: ORG,
		skillId: "sk-docs",
		healthWorkItemId: "wi-docs-health",
		now: NOW.toISOString(),
	};
	await renewFactoryHealthPurpose(db, params);
	await renewFactoryHealthPurpose(db, params);
	const repaired = await db
		.select({ id: workItems.id, version: workItems.version })
		.from(workItems)
		.where(sql`${workItems.workClass} = 'objective'`);
	expect(repaired).toEqual([{ id: "wi-docs-health", version: 2 }]);
});

describe("listFactoryHealth", () => {
	it("keeps a two-day-old weekly factory pending until its first run is due", async () => {
		const db = seed();
		const nextFireAt = "2026-10-20T12:00:00.000Z";
		await db.run(
			sql`UPDATE skill_entries SET lifecycle_state = 'active' WHERE id = 'sk-new'`,
		);
		await db.run(sql`
			INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, enabled, next_fire_at, created_at, params)
			VALUES ('s-new', ${ORG}, 'sk-new', 'tedi-nova', '0 12 * * 2', 1, ${nextFireAt}, '2026-10-13T12:00:00.000Z', '{}')
		`);
		const factories = await listFactoryHealth(db, {
			orgId: ORG,
			now: NOW,
			runLimit: 2,
		});
		expect(factories.find((entry) => entry.slug === "new")).toMatchObject({
			runs: [],
			verdict: "pending",
			reason: `No run yet; the first is due at ${nextFireAt}.`,
		});
	});

	it.each(["off_slot", "skipped"])(
		"reports %s results as skipped rather than completed",
		async (status) => {
			const db = seed();
			await db.run(
				sql`UPDATE skill_runs SET result = ${JSON.stringify({ status, summary: "Outside the local slot window" })} WHERE id = 'r-radar-1'`,
			);
			const radar = (
				await listFactoryHealth(db, { orgId: ORG, now: NOW, runLimit: 2 })
			).find((entry) => entry.slug === "radar")!;
			expect(radar.runs[0]).toMatchObject({ status: "skipped", delivered: 0 });
			expect(radar.verdict).toBe("idle");
			expect(radar.reason).toBe(
				"Run r-radar-1 skipped: Outside the local slot window",
			);
			await db.run(
				sql`UPDATE skill_runs SET status = 'failed' WHERE id = 'r-radar-1'`,
			);
			const failed = (
				await listFactoryHealth(db, { orgId: ORG, now: NOW, runLimit: 2 })
			).find((entry) => entry.slug === "radar")!;
			expect(failed.runs[0]!.status).toBe("failed");
			expect(failed.verdict).toBe("failing");
		},
	);
	it.each([
		{
			backgroundOutcome: {
				classification: "no_change",
				summary: "No assigned Work; no inference performed.",
			},
		},
		{
			noResultReason: "Waiting for the owner's CMS consent.",
			summary: "Completed",
		},
		{ report: "INTAKE: no_updates; reviewed the current dependency pins." },
		{
			summary: { delivered: 7 },
			report: "Factory health: seven factories delivered.",
		},
	])(
		"shows the run's decision or blocker without inventing delivery: %j",
		async (result) => {
			const db = seed();
			await db.run(
				sql`UPDATE skill_runs SET result = ${JSON.stringify(result)} WHERE id = 'r-radar-1'`,
			);
			const radar = (
				await listFactoryHealth(db, { orgId: ORG, now: NOW, runLimit: 2 })
			).find((entry) => entry.slug === "radar")!;
			const expected =
				"noResultReason" in result
					? result.noResultReason
					: "report" in result
						? result.report
						: result.backgroundOutcome.summary;
			expect(radar.reason).toContain(expected);
			expect(radar.reason).not.toContain("created no Work");
			expect(radar.verdict).toBe("idle");
			expect(radar.runs[0]!.delivered).toBe(0);
		},
	);

	it("gives one verdict per factory from its runs and what they delivered", async () => {
		const db = seed();
		const health = await listFactoryHealth(db, {
			orgId: ORG,
			now: NOW,
			runLimit: 5,
		});
		const bySlug = new Map(health.map((entry) => [entry.slug, entry]));

		expect(health.map((entry) => entry.slug).sort()).toEqual([
			"docs",
			"new",
			"qa",
			"radar",
		]);

		const docs = bySlug.get("docs")!;
		expect(docs).toMatchObject({
			verdict: "healthy",
			ranToday: true,
			projectId: "p-docs",
			healthWorkItemId: "wi-docs-health",
			ownerTediName: "Nova",
			nextFireAt: "2026-10-16T06:17:00.000Z",
			lastProofRun: { runId: "r-docs-probe", status: "completed" },
		});
		expect(docs.runs.map((run) => run.runId)).toEqual([
			"r-docs-1",
			"r-docs-0",
			"r-docs-probe",
		]);
		// Items created after the run finished are not its output.
		expect(docs.runs[0]!.outputs).toEqual({
			workItemsCreated: 2,
			comments: 0,
			scorecards: 1,
			outputRevisions: 0,
			emailSends: 0,
		});
		expect(docs.runs[1]!.outputs.outputRevisions).toBe(2);

		// A scorecard alone is not delivery.
		expect(bySlug.get("radar")).toMatchObject({
			verdict: "idle",
			runs: [{ runId: "r-radar-1", delivered: 0, outputs: { scorecards: 1 } }],
		});

		expect(bySlug.get("qa")).toMatchObject({
			verdict: "failing",
			projectId: null,
		});
		expect(bySlug.get("qa")!.reason).toContain("MCP_TARGET_UNRESOLVED");

		expect(bySlug.get("new")).toMatchObject({
			verdict: "not_firing",
			lifecycleState: "draft",
			cron: null,
			ranToday: false,
		});
	});

	it("credits an email-only run for accepted sends, including R2-backed receipts", async () => {
		const db = seed();
		const runId = "r-radar-1";
		const sent = JSON.stringify({
			kind: "workflow_mcp_call",
			status: "succeeded",
			namespace: "tedi",
			method: "send_tedi_email",
			response: {
				truncated: false,
				value: { ok: true, sent: true, messageId: "message-1" },
			},
		});
		const success = "epochs/0/steps/x:notify/1/attempts/1/calls/run/1.json";
		const failed = "epochs/0/steps/x:notify/1/attempts/1/calls/run/2.json";
		const retry = "epochs/0/steps/x:notify/1/attempts/2/calls/run/1.json";
		const timeline = JSON.stringify({
			v: 2,
			k: "mcp",
			ns: "tedi",
			m: "send_tedi_email",
		});
		await db.run(sql`INSERT INTO skill_run_artifacts (id, run_id, path, content_inline, content_r2_key) VALUES
			('send-timeline', ${runId}, ${"timeline/" + success}, ${timeline}, NULL),
			('send-receipt', ${runId}, ${success}, NULL, 'message-receipt'),
			('failure-timeline', ${runId}, ${"timeline/" + failed}, ${timeline}, NULL),
			('failure-receipt', ${runId}, ${failed}, ${sent.replace('"sent":true', '"sent":false')}, NULL),
			('retry-timeline', ${runId}, ${"timeline/" + retry}, ${timeline}, NULL),
			('retry-receipt', ${runId}, ${retry}, NULL, 'message-receipt')`);
		const artifactBucket = {
			get: async (key: string) =>
				key === "message-receipt" ? { text: async () => sent } : null,
		} as Pick<R2Bucket, "get">;
		const radar = (
			await listFactoryHealth(db, {
				orgId: ORG,
				now: NOW,
				runLimit: 2,
				artifactBucket,
			})
		).find((entry) => entry.slug === "radar");
		expect(radar).toMatchObject({
			verdict: "healthy",
			runs: [
				{
					runId,
					delivered: 1,
					outputs: {
						workItemsCreated: 0,
						comments: 0,
						outputRevisions: 0,
						emailSends: 1,
					},
				},
			],
		});
	});
});

it("includes recent failed manual proof runs without crediting schedule health", async () => {
	const db = seed();
	await db.run(sql`INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, status, params, error, started_at, completed_at, created_by, workflow_instance_id, runtime_environment) VALUES
		('proof-failure', ${ORG}, 'sk-docs', 'tedi-nova', 'failed', '{"probe":true}', 'proof failed', '2026-10-15 10:00:00', '2026-10-15 10:01:00', 'user-1', 'proof-failure', 'production'),
		('foreign-proof', 'other-org', 'sk-docs', 'tedi-nova', 'failed', '{"probe":true}', 'private', '2026-10-15 11:00:00', '2026-10-15 11:01:00', 'user-2', 'foreign-proof', 'production')`);
	const docs = (
		await listFactoryHealth(db, { orgId: ORG, now: NOW, runLimit: 2 })
	).find((entry) => entry.slug === "docs")!;
	expect(docs.runs).toHaveLength(2);
	expect(docs.runs[0]).toMatchObject({
		runId: "proof-failure",
		trigger: "manual",
		status: "failed",
		error: "proof failed",
	});
	expect(docs.runs[1]!.runId).toBe("r-docs-1");
	expect(docs.lastProofRun?.runId).toBe("proof-failure");
	expect(docs.verdict).toBe("healthy");
	expect(docs.lastFiredAt).toBe("2026-10-15 06:17:05");
});

it("shows historical manual failures even when no runs fall in the health window", async () => {
	const db = seed();
	await db.run(
		sql`UPDATE skill_schedules SET next_fire_at = '2026-10-15T04:11:00.000Z', last_fire_at = NULL WHERE id = 's-qa'`,
	);
	await db.run(sql`DELETE FROM skill_runs WHERE skill_id = 'sk-qa'`);
	await db.run(
		sql`INSERT INTO skill_runs (id, organization_id, skill_id, tedi_id, status, params, error, started_at, completed_at, created_by, workflow_instance_id, runtime_environment) VALUES ('old-manual', ${ORG}, 'sk-qa', 'tedi-nova', 'failed', '{}', 'manual failure', '2026-07-17 10:00:00', '2026-07-17 10:01:00', 'user-1', 'old-manual', 'production')`,
	);
	const qa = (
		await listFactoryHealth(db, { orgId: ORG, now: NOW, runLimit: 2 })
	).find((entry) => entry.slug === "qa")!;
	expect(qa.runs).toMatchObject([
		{
			runId: "old-manual",
			status: "failed",
			trigger: "manual",
			error: "manual failure",
		},
	]);
	expect(qa.ranToday).toBe(false);
	expect(qa.verdict).toBe("not_firing");
});

describe("factoryVerdict", () => {
	const schedule = {
		enabled: true,
		cron: "17 6 * * *",
		nextFireAt: "2026-10-16T06:17:00.000Z",
		lastError: null,
	};
	const run = (status: string, delivered: number, firedAt: string) => ({
		runId: `r-${status}`,
		status,
		firedAt,
		error: null,
		delivered,
	});

	it("reports an overdue schedule as not firing", () => {
		expect(
			factoryVerdict({
				now: NOW,
				lifecycleState: "active",
				schedule: { ...schedule, nextFireAt: "2026-10-15T09:00:00.000Z" },
				runs: [run("completed", 3, "2026-10-14T09:00:00.000Z")],
			}).verdict,
		).toBe("not_firing");
	});

	it("reports a silent day as not firing", () => {
		expect(
			factoryVerdict({
				now: NOW,
				lifecycleState: "active",
				schedule,
				runs: [run("completed", 3, "2026-10-13T06:17:00.000Z")],
			}).verdict,
		).toBe("not_firing");
	});

	it("judges a weekly factory between runs on its last run", () => {
		const weekly = {
			...schedule,
			cron: "0 8 * * 1",
			nextFireAt: "2026-10-19T08:00:00.000Z",
		};
		expect(
			factoryVerdict({
				now: NOW,
				lifecycleState: "active",
				schedule: weekly,
				runs: [run("completed", 2, "2026-10-12T08:00:00.000Z")],
			}).verdict,
		).toBe("healthy");
		expect(
			factoryVerdict({
				now: NOW,
				lifecycleState: "active",
				schedule: weekly,
				runs: [run("completed", 2, "2026-10-05T08:00:00.000Z")],
			}),
		).toEqual({
			verdict: "not_firing",
			reason:
				"The last run fired at 2026-10-05T08:00:00.000Z; the next was due at 2026-10-12T08:00:00.000Z and did not fire.",
		});
	});

	it("reports a turned-off schedule as paused, not broken", () => {
		expect(
			factoryVerdict({
				now: NOW,
				lifecycleState: "active",
				schedule: { ...schedule, enabled: false },
				runs: [run("completed", 3, "2026-10-01T06:17:00.000Z")],
			}).verdict,
		).toBe("paused");
	});

	it.each([
		["2026-10-15T11:30:00.000Z", "pending"],
		["2026-10-15T10:30:00.000Z", "not_firing"],
		["invalid timestamp", "not_firing"],
	])(
		"judges a factory without runs with next fire time %s as %s",
		(nextFireAt, verdict) => {
			expect(
				factoryVerdict({
					now: NOW,
					lifecycleState: "active",
					schedule: { ...schedule, nextFireAt },
					runs: [],
				}).verdict,
			).toBe(verdict);
		},
	);

	it("judges the newest finished run", () => {
		const today = "2026-10-15T06:17:00.000Z";
		expect(
			factoryVerdict({
				now: NOW,
				lifecycleState: "active",
				schedule,
				runs: [run("running", 0, today), run("completed", 0, today)],
			}).verdict,
		).toBe("idle");
		expect(
			factoryVerdict({
				now: NOW,
				lifecycleState: "active",
				schedule,
				runs: [run("canceled", 0, today), run("completed", 4, today)],
			}).verdict,
		).toBe("failing");
	});
});

describe("loadFactoryBuildState", () => {
	it("finds the bound project, lane skill, schedule and health item by slug", async () => {
		const db = seed();
		const state = await loadFactoryBuildState(db, {
			orgId: ORG,
			slug: "docs",
			projectKey: "DOCS-ELSEWHERE",
		});
		expect(state).toMatchObject({
			skill: { id: "sk-docs", lifecycleState: "active" },
			schedule: { cron: "17 6 * * *", enabled: true },
			project: { id: "p-docs" },
			healthWorkItemId: "wi-docs-health",
		});

		const fresh = await loadFactoryBuildState(db, {
			orgId: ORG,
			slug: "missing",
			projectKey: "OTHER",
		});
		expect(fresh).toEqual({
			skill: null,
			schedule: null,
			project: expect.objectContaining({ id: "p-other" }),
			healthWorkItemId: null,
		});
	});

	it("loads only the selected skill's schedule when an archived skill holds the factory slug", async () => {
		const db = seed();
		await db
			.update(skillEntries)
			.set({ slug: "docs-2" })
			.where(sql`${skillEntries.id} = 'sk-docs'`);
		await db.insert(skillEntries).values({
			id: "sk-docs-archived",
			organizationId: ORG,
			tediId: "tedi-nova",
			title: "Archived docs factory",
			slug: "docs",
			lifecycleState: "archived",
			revision: 3,
			content: "",
		});
		await db.insert(skillSchedules).values({
			id: "s-docs-archived",
			organizationId: ORG,
			skillId: "sk-docs-archived",
			tediId: "tedi-nova",
			cron: "0 0 * * *",
			nextFireAt: "2026-10-16T00:00:00.000Z",
			params: {},
		});

		const params = { orgId: ORG, slug: "docs", projectKey: "DOCS" };
		expect(await loadFactoryBuildState(db, params)).toMatchObject({
			skill: { id: "sk-docs" },
			schedule: { cron: "17 6 * * *", enabled: true },
		});

		await db
			.delete(skillSchedules)
			.where(sql`${skillSchedules.skillId} = 'sk-docs'`);
		expect(await loadFactoryBuildState(db, params)).toMatchObject({
			skill: { id: "sk-docs" },
			schedule: null,
		});
	});
});

describe("factory run context", () => {
	it("resolves tenant-owned binding and current pin without a skill edit", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		sqlite.exec(`INSERT INTO skill_entries (id, organization_id, tedi_id, title, content) VALUES ('skill', 'org', 'owner', 'Lane', '');
   INSERT INTO projects (id, org_id, key, name, status, objective_id, metadata, created_at) VALUES
   ('project', 'org', 'P', 'P', 'active', 'objective', '{"factory":{"slug":"lane","skillId":"skill","workspaceId":"workspace","resourceIds":{"docsSite":"site","dailyCheck":"check"}}}', 'now');
   INSERT INTO os_workspaces (id, organization_id, status, source_blueprint_revision_id, name, created_by_kind, created_by_id) VALUES ('workspace', 'org', 'active', 'revision-1', 'Lane', 'user', 'u');`);
		const db = createDbClient(createD1Facade(sqlite));
		const params = { orgId: "org", skillId: "skill" };
		expect(await resolveFactoryRunContext(db, params)).toMatchObject({
			workspaceId: "workspace",
			projectId: "project",
			objectiveId: "objective",
			ownerTediId: "owner",
			blueprintRevisionId: "revision-1",
			resourceIds: { docsSite: "site", dailyCheck: "check" },
		});
		const before = sqlite
			.prepare("SELECT metadata FROM projects WHERE id = 'project'")
			.get() as { metadata: string };
		const malformed = JSON.parse(before.metadata);
		malformed.factory.resourceIds = { docsSite: 12 };
		sqlite
			.prepare("UPDATE projects SET metadata = ? WHERE id = 'project'")
			.run(JSON.stringify(malformed));
		await expect(resolveFactoryRunContext(db, params)).rejects.toThrow(
			"FACTORY_RESOURCE_IDS_INVALID",
		);
		sqlite
			.prepare("UPDATE projects SET metadata = ? WHERE id = 'project'")
			.run(before.metadata);
		sqlite.exec(
			"UPDATE os_workspaces SET source_blueprint_revision_id = 'revision-2'",
		);
		expect(await resolveFactoryRunContext(db, params)).toMatchObject({
			blueprintRevisionId: "revision-2",
		});
		expect(
			await resolveFactoryRunContext(db, { ...params, orgId: "other" }),
		).toBeNull();
		sqlite.exec("UPDATE os_workspaces SET organization_id = 'other'");
		await expect(resolveFactoryRunContext(db, params)).rejects.toThrow(
			"FACTORY_WORKSPACE_UNAVAILABLE",
		);
		sqlite.exec(
			"UPDATE os_workspaces SET organization_id = 'org', status = 'archived'",
		);
		await expect(resolveFactoryRunContext(db, params)).rejects.toThrow(
			"FACTORY_WORKSPACE_UNAVAILABLE",
		);
		sqlite.exec(
			`INSERT INTO projects (id, org_id, key, name, metadata, created_at) SELECT 'second', org_id, 'Q', name, metadata, created_at FROM projects`,
		);
		await expect(resolveFactoryRunContext(db, params)).rejects.toThrow(
			"FACTORY_BINDING_AMBIGUOUS",
		);
	});
});

describe("factory improvement context", () => {
	it("inherits only current same-owner, same-organization proposal lineage", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		sqlite.exec(`INSERT INTO skill_entries (id, organization_id, tedi_id, title, lifecycle_state, source_skill_id, source_revision, tags, content) VALUES
   ('canonical', 'org', 'owner', 'Canonical', 'active', NULL, NULL, '[]', ''),
   ('proposal', 'org', 'owner', 'Candidate', 'draft', 'canonical', 1, '["workflow-improvement"]', ''),
   ('ordinary-copy', 'org', 'owner', 'Copy', 'draft', 'canonical', 1, '[]', ''),
   ('foreign', 'other', 'owner', 'Foreign', 'draft', 'canonical', 1, '["workflow-improvement"]', ''),
   ('other-owner', 'org', 'other-owner', 'Other owner', 'draft', 'canonical', 1, '["workflow-improvement"]', ''),
   ('stale', 'org', 'owner', 'Stale', 'draft', 'canonical', 2, '["workflow-improvement"]', '');
   INSERT INTO projects (id, org_id, key, name, metadata, created_at) VALUES
   ('project', 'org', 'P', 'Project', '{"factory":{"slug":"factory","skillId":"canonical"}}', 'now'),
   ('foreign-project', 'other', 'F', 'Foreign', '{"factory":{"slug":"factory","skillId":"canonical"}}', 'now');`);
		const db = createDbClient(createD1Facade(sqlite));
		const canonical = await resolveFactoryRunContext(db, {
			orgId: "org",
			skillId: "canonical",
		});
		expect(
			await resolveFactoryRunContext(db, { orgId: "org", skillId: "proposal" }),
		).toEqual(canonical);
		for (const skillId of ["ordinary-copy", "foreign", "other-owner", "stale"])
			expect(
				await resolveFactoryRunContext(db, { orgId: "org", skillId }),
			).toBeNull();
		expect(
			await resolveFactoryRunContext(db, {
				orgId: "other",
				skillId: "foreign",
			}),
		).toBeNull();
		sqlite.exec("UPDATE skill_entries SET revision = 2 WHERE id = 'canonical'");
		expect(
			await resolveFactoryRunContext(db, { orgId: "org", skillId: "proposal" }),
		).toBeNull();
	});
});

it("resolves factory bindings and credits delivery separately from probes on faithful Postgres DDL", async () => {
	const fixture = await createPGliteFacade();
	const { db, engine } = fixture;
	try {
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await engine.exec(ddl);
		await engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Example','example'),('other','Other','other'); INSERT INTO tedis(id,organization_id,name,slug) VALUES ('tedi-nova','org-1','Nova','nova')",
		);
		await db.insert(coreTable(db, skillEntries)).values({
			id: "sk-docs",
			organizationId: ORG,
			tediId: "tedi-nova",
			title: "Docs",
			slug: "docs",
			content: "Factory",
			lifecycleState: "active",
			revision: 2,
		});
		await db.insert(coreTable(db, projects)).values({
			id: "p-docs",
			orgId: ORG,
			key: "DOCS",
			name: "Docs",
			createdAt: "2026-10-01",
			metadata: JSON.parse(binding("docs", "sk-docs", "health")),
		});
		await db.insert(coreTable(db, skillSchedules)).values({
			id: "schedule",
			organizationId: ORG,
			tediId: "tedi-nova",
			skillId: "sk-docs",
			cron: "17 6 * * *",
			params: {},
			enabled: true,
			nextFireAt: "2026-10-16T06:17:00.000Z",
			createdAt: "2026-10-01",
		});
		await db.insert(coreTable(db, workItems)).values([
			{
				id: "health",
				orgId: ORG,
				projectId: "p-docs",
				title: "Health",
				sourceIntentId: "factory:docs:health",
				createdAt: "2026-10-01",
			},
			{
				id: "delivered",
				orgId: ORG,
				projectId: "p-docs",
				title: "Delivery",
				createdAt: "2026-10-15T06:20:00.000Z",
			},
		]);
		for (const [id, probe, startedAt] of [
			["scheduled", false, "2026-10-15 06:17:05"],
			["proof", true, "2026-10-15T07:17:05.000Z"],
		] as const)
			await db.insert(coreTable(db, skillRuns)).values({
				id,
				organizationId: ORG,
				tediId: "tedi-nova",
				skillId: "sk-docs",
				workflowInstanceId: id,
				runtimeEnvironment: "development",
				status: "completed",
				params: { probe },
				result: { summary: "Finished" },
				createdBy: probe ? "manual" : "schedule",
				startedAt,
				completedAt: probe ? "2026-10-15T07:25:00Z" : "2026-10-15T06:25:00Z",
			});
		expect(
			await resolveFactoryRunContext(db, { orgId: ORG, skillId: "sk-docs" }),
		).toMatchObject({
			projectId: "p-docs",
			healthWorkItemId: "health",
			ownerTediId: "tedi-nova",
		});
		expect(
			await resolveFactoryRunContext(db, {
				orgId: "other",
				skillId: "sk-docs",
			}),
		).toBeNull();
		await expect(
			renewFactoryHealthPurpose(db, {
				orgId: ORG,
				skillId: "sk-docs",
				healthWorkItemId: "health",
				now: NOW.toISOString(),
			}),
		).resolves.toBeUndefined();
		expect(
			await loadFactoryBuildState(db, {
				orgId: ORG,
				slug: "docs",
				projectKey: "DOCS",
			}),
		).toMatchObject({
			skill: { id: "sk-docs" },
			schedule: { enabled: true },
			project: { id: "p-docs" },
			healthWorkItemId: "health",
		});
		const health = await listFactoryHealth(db, {
			orgId: ORG,
			now: NOW,
			runLimit: 3,
		});
		expect(health).toMatchObject([
			{
				skillId: "sk-docs",
				verdict: "healthy",
				lastProofRun: { runId: "proof" },
			},
		]);
		expect(
			health[0]?.runs.find((run) => run.runId === "scheduled"),
		).toMatchObject({ delivered: 1, outputs: { workItemsCreated: 1 } });
		expect(
			await listFactoryHealth(db, { orgId: "other", now: NOW, runLimit: 3 }),
		).toEqual([]);
	} finally {
		await fixture.close();
	}
}, 30000);

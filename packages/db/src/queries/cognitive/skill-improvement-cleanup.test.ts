import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	skillEntries,
	skillRuns,
	skillSchedules,
	skillUsageEvents,
	skillWorkflowSources,
} from "../../schema/cognitive";
import {
	adoptSkillImprovementCopy,
	removeSkillImprovementCopy,
	sweepAbandonedSkillImprovements,
} from "./skill-improvement-cleanup";

describe("workflow improvement cleanup", () => {
	let db: DbClient;
	let engine: Awaited<ReturnType<typeof createMigratedPostgres>>["engine"];
	let onQuery: ((query: string) => void) | undefined;
	const now = new Date("2026-11-05T03:00:00Z");
	beforeEach(async () => {
		onQuery = undefined;
		const fixture = await createMigratedPostgres((query) => onQuery?.(query));
		onTestFinished(fixture.close);
		({ db, engine } = fixture);
		await engine.exec(`
			INSERT INTO organizations (id, name, slug)
			VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other');
			INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('tedi-1', 'org-1', 'Worker', 'worker');
		`);
		await db.insert(coreTable(db, skillEntries)).values({
			id: "main",
			organizationId: "org-1",
			title: "Main",
			content: "Original",
			revision: 2,
			revisionReasoning: "Original history",
		});
	});
	async function copy(
		id = "copy",
		overrides: Partial<typeof skillEntries.$inferInsert> = {},
	) {
		await db.insert(coreTable(db, skillEntries)).values({
			id,
			organizationId: "org-1",
			tediId: "tedi-1",
			title: id,
			content: "Candidate",
			sourceSkillId: "main",
			sourceRevision: 2,
			tags: ["workflow-improvement"],
			createdAt: "2026-11-04 03:00:00",
			updatedAt: "2026-11-04 03:00:00",
			...overrides,
		});
	}
	async function run(status: typeof skillRuns.$inferInsert.status) {
		await db.insert(coreTable(db, skillRuns)).values({
			id: "run",
			organizationId: "org-1",
			skillId: "copy",
			tediId: "tedi-1",
			workflowInstanceId: "instance",
			runtimeEnvironment: "production",
			status,
		});
	}
	const reject = () =>
		removeSkillImprovementCopy(db, {
			organizationId: "org-1",
			id: "copy",
			reason: "Rejected: simpler workflow preferred",
			now,
		});
	const history = async () =>
		(
			await engine.query(
				"SELECT revision_reasoning FROM skill_entries WHERE id = 'main'",
			)
		).rows[0];
	it("rejects once, cascades runs, usage, sources and timers, and retains history", async () => {
		await copy();
		await run("completed");
		await db.insert(coreTable(db, skillUsageEvents)).values({
			id: "usage",
			organizationId: "org-1",
			skillId: "copy",
			runId: "run",
			source: "workflow_run",
			outcome: "success",
		});
		await db
			.insert(coreTable(db, skillWorkflowSources))
			.values({ skillId: "copy", sha256: "digest", workflowSource: "source" });
		await db.insert(coreTable(db, skillSchedules)).values({
			id: "timer",
			organizationId: "org-1",
			skillId: "copy",
			tediId: "tedi-1",
			cron: "0 0 * * *",
			params: {},
			nextFireAt: now.toISOString(),
		});
		expect(await reject()).toBe(true);
		for (const table of [
			"skill_runs",
			"skill_usage_events",
			"skill_workflow_sources",
			"skill_schedules",
		])
			expect(
				(await engine.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0],
			).toEqual({ n: 0 });
		expect(await history()).toEqual({
			revision_reasoning:
				"Original history\nRemoved 1 workflow improvement copy (copy): Rejected: simpler workflow preferred",
		});
		expect(await reject()).toBe(false);
		expect(await db.select().from(coreTable(db, skillEntries))).toHaveLength(1);
	});
	it("sweeps superseded copies and seven-day drafts, keeping current and recently changed proposals", async () => {
		await copy("superseded", { sourceRevision: 1, lifecycleState: "stale" });
		await copy("expired", {
			createdAt: "2026-10-29 03:00:00",
			updatedAt: "2026-10-29 03:00:00",
		});
		await copy("fresh");
		await copy("reviewed", {
			createdAt: "2026-10-01",
			updatedAt: "2026-11-04",
		});
		await copy("ordinary", { tags: [] });
		await copy("foreign", { organizationId: "org-2", sourceRevision: 1 });
		expect(await sweepAbandonedSkillImprovements(db, { now })).toEqual({
			removedIds: ["expired", "superseded"],
		});
		expect(await history()).toEqual({
			revision_reasoning: expect.stringContaining("(expired)"),
		});
		expect(await history()).toEqual({
			revision_reasoning: expect.stringContaining("(superseded)"),
		});
		expect(await sweepAbandonedSkillImprovements(db, { now })).toEqual({
			removedIds: [],
		});
	});
	it.each(["queued", "running", "paused"] as const)(
		"keeps %s runs during rejection and sweeping",
		async (status) => {
			await copy("copy", { sourceRevision: 1 });
			await run(status);
			expect(await reject()).toBe(false);
			expect(await sweepAbandonedSkillImprovements(db, { now })).toEqual({
				removedIds: [],
			});
			expect(await history()).toEqual({
				revision_reasoning: "Original history",
			});
		},
	);
	it("keeps adopted copies and their certified runs", async () => {
		await copy("copy", {
			sourceRevision: 1,
			improvementAdoption: {
				activatedIntoRevision: 2,
				certificationRunId: "run",
				adoptedAt: now.toISOString(),
				reason: "Adopted",
			},
		});
		await run("completed");
		expect(await reject()).toBe(false);
		expect(await sweepAbandonedSkillImprovements(db, { now })).toEqual({
			removedIds: [],
		});
		expect(await db.select().from(coreTable(db, skillRuns))).toHaveLength(1);
	});
	it("keeps legacy adoption evidence recorded only on the main skill", async () => {
		await copy("copy", { sourceRevision: 1 });
		await engine.exec(
			"UPDATE skill_entries SET revision_reasoning = 'Workflow improvement copy activated by user owner after certified run run' WHERE id = 'main'",
		);
		expect(await reject()).toBe(false);
		expect(await sweepAbandonedSkillImprovements(db, { now })).toEqual({
			removedIds: [],
		});
	});
	it("rechecks active runs after selecting abandoned copies", async () => {
		await copy("copy", { sourceRevision: 1 });
		await run("completed");
		let competingWrite: Promise<void> | undefined;
		onQuery = (query) => {
			if (
				!competingWrite &&
				/^with "removed"\s+as\s*\(delete from "skill_entries"/i.test(query)
			) {
				competingWrite = engine.exec(
					"UPDATE skill_runs SET status = 'running' WHERE id = 'run'",
				);
			}
		};
		expect(await sweepAbandonedSkillImprovements(db, { now })).toEqual({
			removedIds: [],
		});
		expect(competingWrite).toBeDefined();
		await competingWrite;
		expect(await history()).toEqual({ revision_reasoning: "Original history" });
	});

	it("rolls back history if cascade deletion fails", async () => {
		await copy();
		await engine.exec(
			`CREATE FUNCTION block_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$;
			 CREATE TRIGGER fail_delete BEFORE DELETE ON skill_entries FOR EACH ROW EXECUTE FUNCTION block_write();`,
		);
		await expect(reject()).rejects.toThrow();
		expect(await history()).toEqual({ revision_reasoning: "Original history" });
	});
	it("rolls back deletion and cascades when writing history fails", async () => {
		await copy();
		await run("completed");
		await engine.exec(
			`CREATE FUNCTION block_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$;
			 CREATE TRIGGER fail_history BEFORE UPDATE ON skill_entries FOR EACH ROW WHEN (OLD.id = 'main') EXECUTE FUNCTION block_write();`,
		);
		await expect(reject()).rejects.toThrow();
		expect(await db.select().from(coreTable(db, skillEntries))).toHaveLength(2);
		expect(await db.select().from(coreTable(db, skillRuns))).toHaveLength(1);
	});

	it("does not mistake the rejection reason for a previous adoption", async () => {
		await copy();
		expect(
			await removeSkillImprovementCopy(db, {
				organizationId: "org-1",
				id: "copy",
				reason:
					"Workflow improvement copy activated by user was only an example",
			}),
		).toBe(true);
	});

	it("adopts atomically and cannot adopt a copy removed after the initial read", async () => {
		await copy();
		const entries = await db.select().from(coreTable(db, skillEntries));
		const baseline = entries.find((e) => e.id === "main")!;
		const proposal = entries.find((e) => e.id === "copy")!;
		const params = {
			baseline,
			proposal,
			baselineUpdates: {
				content: "Candidate",
				revision: 3,
				revisionReasoning: "Workflow improvement copy activated by user owner",
			},
			proposalUpdates: {
				lifecycleState: "archived" as const,
				revision: 2,
				improvementAdoption: {
					activatedIntoRevision: 3,
					certificationRunId: null,
					adoptedAt: now.toISOString(),
					reason: "Adopted",
				},
			},
		};
		expect(await adoptSkillImprovementCopy(db, params)).toBe(true);
		expect(await reject()).toBe(false);
		expect(await sweepAbandonedSkillImprovements(db, { now })).toEqual({
			removedIds: [],
		});
		await copy("other");
		const other = (await db.select().from(coreTable(db, skillEntries))).find(
			(e) => e.id === "other",
		)!;
		expect(
			await removeSkillImprovementCopy(db, {
				organizationId: "org-1",
				id: "other",
				reason: "Rejected",
			}),
		).toBe(true);
		expect(
			await adoptSkillImprovementCopy(db, {
				...params,
				proposal: other,
				baseline: { ...baseline, revision: 3 },
				baselineUpdates: { ...params.baselineUpdates, revision: 4 },
			}),
		).toBe(false);
		expect(
			(await db.select().from(coreTable(db, skillEntries))).find(
				(e) => e.id === "main",
			)?.revision,
		).toBe(3);
	});
});

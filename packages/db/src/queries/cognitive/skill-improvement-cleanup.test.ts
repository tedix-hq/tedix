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
import { getSkillEntry } from "./skill-lookups";

describe("workflow improvement cleanup", () => {
	let db: DbClient;
	let engine: Awaited<ReturnType<typeof createMigratedPostgres>>["engine"];
	let onQuery: ((params: unknown[]) => void) | undefined;
	const now = new Date("2026-11-05T03:00:00Z");
	const originalHistory = "Original history";
	const rejectionReason =
		'Rejected: "Workflow improvement copy activated by user" was only an example';
	beforeEach(async () => {
		onQuery = undefined;
		const fixture = await createMigratedPostgres((_, params) =>
			onQuery?.(params),
		);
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
			revisionReasoning: originalHistory,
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
	async function run(
		status: typeof skillRuns.$inferInsert.status,
		skillId = "copy",
	) {
		await db.insert(coreTable(db, skillRuns)).values({
			id: `run-${skillId}`,
			organizationId: "org-1",
			skillId,
			tediId: "tedi-1",
			workflowInstanceId: `instance-${skillId}`,
			runtimeEnvironment: "production",
			status,
		});
	}
	const reject = (id = "copy") =>
		removeSkillImprovementCopy(db, {
			organizationId: "org-1",
			id,
			reason: rejectionReason,
			now,
		});
	const sweep = async (limit?: number) =>
		(await sweepAbandonedSkillImprovements(db, { now, limit })).removedIds;
	const entry = (id: string) => getSkillEntry(db, id);
	const history = async () =>
		(await entry("main"))?.revisionReasoning?.split("\n");
	it("rejects once, cascades runs, usage, sources and timers, and retains history", async () => {
		await copy();
		await run("completed");
		await db.insert(coreTable(db, skillUsageEvents)).values({
			id: "usage",
			organizationId: "org-1",
			skillId: "copy",
			runId: "run-copy",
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
		expect(await reject()).toBe(false);
		expect(await entry("copy")).toBeUndefined();
		for (const table of [
			"skill_runs",
			"skill_usage_events",
			"skill_workflow_sources",
			"skill_schedules",
		])
			expect(
				(await engine.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0],
			).toEqual({ n: 0 });
		expect(await history()).toEqual([
			originalHistory,
			expect.stringContaining(rejectionReason),
		]);
	});
	it("pages superseded copies and seven-day drafts while skipping protected proposals", async () => {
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
		await copy("a-ordinary", { tags: [], sourceRevision: 1 });
		await copy("foreign", { organizationId: "org-2", sourceRevision: 1 });
		expect(await sweep(1)).toEqual(["expired"]);
		expect(await sweep()).toEqual(["superseded"]);
		expect(await history()).toEqual([
			originalHistory,
			expect.stringContaining("(expired)"),
			expect.stringContaining("(superseded)"),
		]);
	});
	it("keeps queued, running and paused runs during rejection and sweeping", async () => {
		for (const status of ["queued", "running", "paused"] as const) {
			await copy(status, { sourceRevision: 1 });
			await run(status, status);
			expect(await reject(status)).toBe(false);
		}
		expect(await sweep()).toEqual([]);
		expect(await history()).toEqual([originalHistory]);
	});
	it("keeps legacy adoption evidence recorded only on the main skill", async () => {
		await copy("copy", { sourceRevision: 1 });
		await engine.exec(
			"UPDATE skill_entries SET revision_reasoning = 'Workflow improvement copy activated by user owner after certified run run-copy' WHERE id = 'main'",
		);
		expect(await reject()).toBe(false);
		expect(await sweep()).toEqual([]);
	});
	it("rechecks active runs after selecting abandoned copies", async () => {
		await copy("copy", { sourceRevision: 1 });
		await run("completed");
		let competingWrite: Promise<void> | undefined;
		onQuery = (params) => {
			// The per-copy lookup follows the sweep's candidate selection.
			if (!competingWrite && params.includes("copy")) {
				competingWrite = engine.exec(
					"UPDATE skill_runs SET status = 'running' WHERE id = 'run-copy'",
				);
			}
		};
		expect(await sweep()).toEqual([]);
		expect(competingWrite).toBeDefined();
		await competingWrite;
		expect(await history()).toEqual([originalHistory]);
	});

	it.each(["DELETE", "UPDATE"])(
		"preserves history, copy and runs when %s fails",
		async (operation) => {
			await copy();
			await run("completed");
			await engine.exec(
				`CREATE FUNCTION block_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$;
				 CREATE TRIGGER fail_write BEFORE ${operation} ON skill_entries FOR EACH ROW EXECUTE FUNCTION block_write();`,
			);
			await expect(reject()).rejects.toThrow();
			expect(await history()).toEqual([originalHistory]);
			expect(await entry("copy")).toBeDefined();
			expect(await db.select().from(coreTable(db, skillRuns))).toHaveLength(1);
		},
	);

	it("keeps adopted copies and certified runs, and prevents adoption after rejection", async () => {
		await copy();
		await run("completed");
		const params = {
			baseline: (await entry("main"))!,
			proposal: (await entry("copy"))!,
			baselineUpdates: {
				content: "Candidate",
				revision: 3,
			},
			proposalUpdates: {
				lifecycleState: "archived" as const,
				revision: 2,
				improvementAdoption: {
					activatedIntoRevision: 3,
					certificationRunId: "run-copy",
					adoptedAt: now.toISOString(),
					reason: "Adopted",
				},
			},
		};
		expect(await adoptSkillImprovementCopy(db, params)).toBe(true);
		expect(await reject()).toBe(false);
		expect(await sweep()).toEqual([]);
		expect(await db.select().from(coreTable(db, skillRuns))).toHaveLength(1);
		await copy("other");
		const other = (await entry("other"))!;
		expect(await reject("other")).toBe(true);
		expect(
			await adoptSkillImprovementCopy(db, {
				...params,
				proposal: other,
				baseline: (await entry("main"))!,
				baselineUpdates: { ...params.baselineUpdates, revision: 4 },
			}),
		).toBe(false);
		expect(await entry("main")).toMatchObject({
			content: "Candidate",
			revision: 3,
		});
	});
});

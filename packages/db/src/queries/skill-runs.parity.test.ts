import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	skillEntries,
	skillRuns,
	skillWorkflowSources,
} from "../schema/cognitive";
import { commitmentWakeOutbox } from "../schema/commitment-wake-outbox";
import { createD1Facade } from "../test/d1-facade";
import {
	corePostgresMigrations,
	createTestPostgres,
} from "../test/test-postgres";
import { tableDdl } from "../test/schema-ddl";
import {
	createPinnedSkillRun,
	createPinnedSkillRunWithinCap,
} from "./skill-runs/create";
import {
	getLatestReportedSkillRun,
	getSkillRun,
	listFailedSkillRunEvents,
	listSkillRunsAwaitingReconcile,
} from "./skill-runs/reports";
import {
	listLatestSkillRunsForSkills,
	listSkillRunsForOrg,
	listSkillRunsForSkill,
	listSkillRunsForTedi,
	listSkillWorkflowRetryCandidateRuns,
} from "./skill-runs/list";
import { retireSkillRunForRevocation } from "./skill-runs/lifecycle";

const at = "2026-11-20T12:00:00.000Z";
const env = "development";

function skillFixture(id: string, organizationId = "org") {
	return {
		id,
		organizationId,
		title: id,
		slug: id,
		content: "Procedure",
		lifecycleState: "active",
	} as const;
}

function completedRun(id: string, skillId = "skill") {
	return {
		id,
		skillId,
		organizationId: "org",
		tediId: "tedi",
		workflowInstanceId: id,
		runtimeEnvironment: env,
		status: "completed",
		startedAt: at,
		completedAt: at,
	} as const;
}

for (const store of ["d1", "postgres"] as const)
	describe(`skill history ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			const pending: (() => Promise<unknown>)[] = [];
			if (store === "d1") {
				const sqlite = new DatabaseSync(":memory:");
				sqlite.exec(`
					PRAGMA foreign_keys = ON;
					CREATE TABLE organizations(id TEXT PRIMARY KEY);
					CREATE TABLE tedis(id TEXT PRIMARY KEY);
					CREATE TABLE memory_domains(id TEXT PRIMARY KEY);
					CREATE TABLE apps(id TEXT PRIMARY KEY);
					INSERT INTO organizations VALUES ('org'),('other');
					INSERT INTO tedis VALUES ('tedi');
				`);
				for (const table of [
					skillEntries,
					skillRuns,
					skillWorkflowSources,
					commitmentWakeOutbox,
				])
					for (const ddl of tableDdl(table)) sqlite.exec(ddl);
				const migration = readFileSync(
					new URL(
						"../../drizzle/20261125162023_commitment_wake_outbox/migration.sql",
						import.meta.url,
					),
					"utf8",
				);
				for (const statement of migration.split("--> statement-breakpoint"))
					if (/CREATE TRIGGER commitment_wake_outbox_skill_/.test(statement))
						sqlite.exec(statement);
				db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
				close = () => sqlite.close();
			} else {
				const fixture = await createTestPostgres();
				db = fixture.db;
				close = fixture.close;
				for (const migration of corePostgresMigrations())
					for (const ddl of migration.sql)
						if (ddl.includes("CREATE FUNCTION skill_run_commitment_wake"))
							pending.push(() => fixture.engine.exec(ddl));
						else await fixture.engine.exec(ddl);
				await fixture.engine.exec(`
					INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other');
					INSERT INTO tedis(id,organization_id,name,slug) VALUES ('tedi','org','Tedi','tedi');
				`);
			}
			await db
				.insert(coreTable(db, skillEntries))
				.values([
					{ ...skillFixture("skill"), tags: ["tag"] },
					skillFixture("quiet"),
					skillFixture("foreign", "other"),
				]);
			await db.insert(coreTable(db, skillRuns)).values({
				...completedRun("backfill"),
				originTediRunId: "origin",
			});
			for (const apply of pending) await apply();
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it.runIf(store === "postgres")(
			"caps pending admissions and rolls back a conflicting workflow pin",
			async () => {
				const input = {
					runId: "pinned",
					skillId: "skill",
					tediId: "tedi",
					orgId: "org",
					workflowInstanceId: "pinned",
					runtimeEnvironment: "production",
					params: { nested: [1, true] },
					workflowSource: "return 1;",
					certification: true,
				} as const;
				const cap = { max: 1, since: "2000-01-01" };
				expect(await createPinnedSkillRunWithinCap(db, input, cap)).toBe(true);
				expect(
					await createPinnedSkillRunWithinCap(
						db,
						{ ...input, runId: "refused", workflowInstanceId: "refused" },
						cap,
					),
				).toBe(false);
				expect(
					await getSkillRun(db, "refused", "org", input.runtimeEnvironment),
				).toBeUndefined();
				await expect(
					createPinnedSkillRun(db, { ...input, workflowSource: "different" }),
				).rejects.toThrow();
				expect(
					await getSkillRun(db, "pinned", "org", input.runtimeEnvironment),
				).toMatchObject({
					params: input.params,
					certification: true,
					workflowSource: input.workflowSource,
				});
				expect(
					await getSkillRun(db, "pinned", "other", input.runtimeEnvironment),
				).toBeUndefined();
				expect(await db.$count(coreTable(db, skillWorkflowSources))).toBe(1);
			},
		);

		it.runIf(store === "postgres")(
			"reports typed JSON summaries and applies tags, trigger, time and privacy filters",
			async () => {
				await db.insert(coreTable(db, skillRuns)).values([
					{
						...completedRun("reported"),
						certification: true,
						params: { privateInput: "hidden" },
						capabilityManifest: {},
						result: {
							status: "delivered",
							workItemId: "work",
							summary: "Delivered",
							cards: 2,
						},
					},
					{
						...completedRun("old-report"),
						certification: true,
						startedAt: "2026-11-19T12:00:00.000Z",
						completedAt: "2026-11-19T12:00:00.000Z",
					},
				]);
				const options = {
					skillTag: "tag",
					trigger: "test" as const,
					startedAfter: at,
				};
				expect(
					await listSkillRunsForTedi(db, "org", "tedi", env, options),
				).toMatchObject([
					{
						id: "reported",
						outcome: "delivered",
						trigger: "test",
						resultSummary: "Delivered",
						workItemId: "work",
					},
				]);
				expect(
					await listSkillRunsForOrg(db, "org", env, {
						...options,
						metadataOnly: true,
					}),
				).toMatchObject([{ params: null, capabilityManifest: null }]);
				expect(
					await listSkillRunsForSkill(db, "org", "skill", env, {
						skillTag: "wrong",
					}),
				).toEqual([]);
				expect(await listSkillRunsForOrg(db, "other", env)).toEqual([]);
				expect(
					await getLatestReportedSkillRun(db, {
						organizationId: "org",
						skillId: "skill",
						runtimeEnvironment: env,
						skippedResultStatuses: ["skipped"],
					}),
				).toMatchObject({ cards: 2, summary: "Delivered" });
			},
		);

		it.runIf(store === "postgres")(
			"finds the latest tenant run in a large skill set, breaking ties by id",
			async () => {
				await db.insert(coreTable(db, skillRuns)).values([
					completedRun("latest-a", "quiet"),
					completedRun("latest-b", "quiet"),
					{
						...completedRun("foreign-run", "foreign"),
						organizationId: "other",
					},
				]);
				const ids = [
					...Array.from({ length: 200 }, (_, index) => `missing-${index}`),
					"quiet",
					"foreign",
				];
				expect(
					(await listLatestSkillRunsForSkills(db, "org", ids, env)).map(
						(row) => row.id,
					),
				).toEqual(["latest-b"]);
			},
		);

		it.runIf(store === "postgres")(
			"surfaces admission failures and fences revocation by execution epoch",
			async () => {
				const runs = coreTable(db, skillRuns);
				await db.insert(runs).values({
					...completedRun("retry", "quiet"),
					status: "failed",
					result: { summary: 123, cards: 1.5 },
					error: "WORKFLOW_ADMISSION_CREATE_FAILED: unavailable",
				});
				expect(await listSkillRunsAwaitingReconcile(db, env, 10)).toMatchObject(
					[{ id: "retry" }],
				);
				expect(
					await listSkillWorkflowRetryCandidateRuns(db, "org", env),
				).toMatchObject([{ id: "retry" }]);
				expect(
					await getLatestReportedSkillRun(db, {
						organizationId: "org",
						skillId: "quiet",
						runtimeEnvironment: env,
						skippedResultStatuses: [],
					}),
				).toMatchObject({ cards: null, summary: null });
				expect(
					await listFailedSkillRunEvents(db, {
						organizationId: "org",
						after: null,
						limit: 10,
					}),
				).toMatchObject([{ id: "retry", errorClass: "admission" }]);
				await db
					.update(runs)
					.set({ error: "Execution error" })
					.where(eq(runs.id, "retry"));
				const retire = (expectedExecutionEpoch: number) =>
					retireSkillRunForRevocation(db, {
						runId: "retry",
						organizationId: "org",
						runtimeEnvironment: env,
						expectedExecutionEpoch,
					});
				expect(await retire(1)).toBe(false);
				expect(await retire(0)).toBe(true);
				expect(
					await listSkillWorkflowRetryCandidateRuns(db, "org", env),
				).toEqual([]);
			},
		);

		it("records terminal wake effects once per epoch and rolls them back with the source batch", async () => {
			const runs = coreTable(db, skillRuns);
			const outbox = coreTable(db, commitmentWakeOutbox);
			const wakesFor = (id: string) =>
				db.select().from(outbox).where(eq(outbox.sourceId, id));
			const terminalRun = (id: string) => ({
				...completedRun(id),
				originTediRunId: "origin",
			});
			expect(await wakesFor("backfill")).toMatchObject([
				{ nextSendAt: "2026-11-20T12:00:30.000Z" },
			]);
			await db.insert(runs).values(terminalRun("wake"));
			expect(await wakesFor("wake")).toMatchObject([
				{
					changeKey: "skill:wake:0:completed",
					nextSendAt: "2026-11-20T12:00:30.000Z",
				},
			]);
			await db
				.update(runs)
				.set({ error: "unchanged" })
				.where(eq(runs.id, "wake"));
			await db
				.update(runs)
				.set({ executionEpoch: 1 })
				.where(eq(runs.id, "wake"));
			expect(
				(await wakesFor("wake")).map((row) => row.changeKey).sort(),
			).toEqual(["skill:wake:0:completed", "skill:wake:1:completed"]);
			await expect(
				db.batch([
					db.insert(runs).values(terminalRun("rollback")),
					db.insert(runs).values(terminalRun("wake")),
				]),
			).rejects.toThrow();
			expect(await wakesFor("rollback")).toEqual([]);
			expect(
				await db.select().from(runs).where(eq(runs.id, "rollback")),
			).toEqual([]);
		});

		it("round-trips JSON metadata and certification on an uncapped pinned run", async () => {
			const input: Parameters<typeof createPinnedSkillRun>[1] = {
				runId: "uncapped",
				skillId: "skill",
				tediId: "tedi",
				orgId: "org",
				workflowInstanceId: "uncapped",
				runtimeEnvironment: "production",
				params: { nested: [1, true] },
				capabilityManifest: { tools: ["list_events"] },
				resourceAccessEnvelope: { version: 1, sources: [] },
				certification: true,
				workflowSource: "return 2;",
			};
			await createPinnedSkillRun(db, input);
			expect(
				await getSkillRun(
					db,
					input.runId,
					input.orgId,
					input.runtimeEnvironment,
				),
			).toMatchObject({
				params: input.params,
				capabilityManifest: input.capabilityManifest,
				resourceAccessEnvelope: input.resourceAccessEnvelope,
				certification: true,
				workflowSource: input.workflowSource,
			});
		});
	});

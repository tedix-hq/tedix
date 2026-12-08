import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { organizationPurposeCharters } from "../schema/organization-purpose";
import { tediObjectives } from "../schema/tedi-objectives";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { createProject, updateProject } from "./projects";
import {
	createObjective,
	deleteObjective,
	getObjectiveById,
	listObjectives,
	topActiveObjectiveQuery,
	updateObjective,
} from "./tedi-objectives";
import { createWorkCase, getWorkCase, listWorkCases } from "./work-items/cases";
import { resolveWorkItemPurpose } from "./work-items/purpose";

const baseParams = {
	tediId: "tedi-1",
	orgId: "org-1",
	title: "Keep the MCP app healthy",
	createdAt: "2026-07-16T00:00:00.000Z",
} as const;

it("backfills legacy goal ownership without losing project, Work or task links in D1", async () => {
	const migration = "20261208013755_goal-accountable-owner";
	const sqlite = createMigratedSqlite({ beforeMigration: migration });
	sqlite.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org');
		INSERT INTO tedis(id,organization_id,name,slug) VALUES ('tedi','org','Tedi','tedi');
		INSERT INTO tedi_objectives(id,tedi_id,org_id,title,created_at)
			VALUES ('goal','tedi','org','Legacy goal','2026-11-01');
		INSERT INTO projects(id,org_id,key,name,objective_id,created_at)
			VALUES ('project','org','PRJ','Project','goal','2026-11-01');
		INSERT INTO tedi_tasks(id,org_id,tedi_id,objective_id,title,created_at)
			VALUES ('task','org','tedi','goal','Legacy task','2026-11-01');
		INSERT INTO work_items(id,org_id,project_id,objective_id,internal_task_id,title,work_class,created_at,admission_spec_revision)
			VALUES ('work','org','project','goal','task','Work','objective','2026-11-01','test');
	`);
	const sql = readFileSync(
		new URL(`../../drizzle/${migration}/migration.sql`, import.meta.url),
		"utf8",
	);
	sqlite.exec(`BEGIN; ${sql} COMMIT;`);

	const db = createDbClient(createD1Facade(sqlite));
	expect(await getObjectiveById(db, "goal")).toMatchObject({
		tediId: "tedi",
		accountableOwnerType: "tedi",
		accountableOwnerId: "tedi",
	});
	expect(
		sqlite
			.prepare("SELECT objective_id FROM projects WHERE id='project'")
			.get(),
	).toMatchObject({ objective_id: "goal" });
	expect(
		sqlite
			.prepare(
				"SELECT objective_id, internal_task_id FROM work_items WHERE id='work'",
			)
			.get(),
	).toMatchObject({ objective_id: "goal", internal_task_id: "task" });
	expect(
		sqlite.prepare("SELECT objective_id FROM tedi_tasks WHERE id='task'").get(),
	).toMatchObject({ objective_id: "goal" });
	expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

describe.each(["d1", "postgres"] as const)("tedi-objectives (%s)", (store) => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	let readLinkedDomains: (id: string) => Promise<unknown>;
	let writeLinkedDomains: (id: string, value: string) => Promise<void>;

	beforeAll(async () => {
		if (store === "d1") {
			const sqlite = createMigratedSqlite();
			db = createDbClient(createD1Facade(sqlite));
			close = () => sqlite.close();
			readLinkedDomains = async (id) =>
				sqlite
					.prepare("SELECT linked_domains FROM tedi_objectives WHERE id = ?")
					.get(id)?.linked_domains;
			writeLinkedDomains = async (id, value) => {
				sqlite
					.prepare("UPDATE tedi_objectives SET linked_domains = ? WHERE id = ?")
					.run(value, id);
			};
		} else {
			const fixture = await createPGliteFacade();
			db = fixture.db;
			close = fixture.close;
			for (const migration of readMigrationFiles({
				migrationsFolder: fileURLToPath(
					new URL("../../drizzle-pg", import.meta.url),
				),
			}))
				for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			readLinkedDomains = async (id) =>
				(
					await fixture.engine.query<{ linked_domains: unknown }>(
						"SELECT linked_domains FROM tedi_objectives WHERE id = $1",
						[id],
					)
				).rows[0]?.linked_domains;
			writeLinkedDomains = async (id, value) => {
				await fixture.engine.query(
					"UPDATE tedi_objectives SET linked_domains = $1::jsonb WHERE id = $2",
					[value, id],
				);
			};
		}
		await db.insert(coreTable(db, organizations)).values([
			{ id: "org-1", name: "Org 1", slug: "org-1" },
			{ id: "org-2", name: "Org 2", slug: "org-2" },
		]);
		await db.insert(coreTable(db, tedis)).values([
			{ id: "tedi-1", organizationId: "org-1", name: "Tedi 1", slug: "tedi-1" },
			{ id: "tedi-2", organizationId: "org-2", name: "Tedi 2", slug: "tedi-2" },
		]);
	}, 30_000);

	beforeEach(async () => {
		await db.delete(coreTable(db, tediObjectives));
		await db.delete(coreTable(db, organizationPurposeCharters));
	});

	afterAll(async () => {
		await close?.();
	});

	it("omits retired domains from reads and writes without changing stored history", async () => {
		const created = await createObjective(db, {
			id: "old-domains",
			tediId: "tedi-1",
			orgId: "org-1",
			title: "Current objective",
			type: "one_time",
			createdAt: "2026-11-01T00:00:00.000Z",
		});
		expect(created).not.toHaveProperty("linkedDomains");
		await writeLinkedDomains(created.id, '["historical"]');
		const updated = await updateObjective(db, created.id, {
			title: "Updated objective",
			progress: { step: 2 },
			updatedAt: "2026-11-02T00:00:00.000Z",
		});
		expect(updated).not.toHaveProperty("linkedDomains");
		expect(updated?.progress).toEqual({ step: 2 });
		expect(await getObjectiveById(db, created.id)).not.toHaveProperty(
			"linkedDomains",
		);
		const page = await listObjectives(db, { orgId: "org-1" });
		expect(page.total).toBe(1);
		expect(page.data[0]).not.toHaveProperty("linkedDomains");
		const stored = await readLinkedDomains(created.id);
		expect(typeof stored === "string" ? JSON.parse(stored) : stored).toEqual([
			"historical",
		]);
	});

	it("selects the lowest-priority active objective in the organization directly and as a subquery", async () => {
		await createObjective(db, {
			...baseParams,
			id: "obj-other-org",
			orgId: "org-2",
			tediId: "tedi-2",
			priority: 0,
			type: "one_time",
		});
		await createObjective(db, {
			...baseParams,
			id: "obj-paused",
			priority: 0,
			type: "one_time",
		});
		await updateObjective(db, "obj-paused", {
			status: "paused",
			updatedAt: "2026-07-17T00:00:00.000Z",
		});
		await createObjective(db, {
			...baseParams,
			id: "obj-b",
			priority: 1,
			type: "one_time",
		});
		await createObjective(db, {
			...baseParams,
			id: "obj-a",
			priority: 1,
			type: "one_time",
		});
		await createObjective(db, {
			...baseParams,
			id: "obj-low",
			priority: 5,
			type: "one_time",
		});

		expect(await topActiveObjectiveQuery(db, "org-1")).toEqual([
			{ id: "obj-a" },
		]);

		const objectives = coreTable(db, tediObjectives);
		const matched = await db
			.select({
				id: objectives.id,
				isTop:
					sql<number>`${objectives.id} = (${topActiveObjectiveQuery(db, "org-1")})`.as(
						"is_top",
					),
			})
			.from(objectives)
			.where(eq(objectives.orgId, "org-1"))
			.orderBy(objectives.id);
		expect(
			matched.map((row) => ({ id: row.id, isTop: Boolean(row.isTop) })),
		).toEqual([
			{ id: "obj-a", isTop: true },
			{ id: "obj-b", isTop: false },
			{ id: "obj-low", isTop: false },
			{ id: "obj-paused", isTop: false },
		]);
	});

	it("retires rather than deleting an objective anchor", async () => {
		await createObjective(db, {
			...baseParams,
			id: "obj-retire",
			type: "one_time",
		});
		const retiredAt = "2026-07-20T00:00:00.000Z";
		expect(await deleteObjective(db, "obj-retire", retiredAt)).toBe(true);
		expect(await getObjectiveById(db, "obj-retire")).toMatchObject({
			status: "failed",
			completedAt: retiredAt,
		});
	});

	it("persists and reassigns a goal with no assigned tedi", async () => {
		const created = await createObjective(db, {
			...baseParams,
			id: "owned-goal",
			tediId: undefined,
			accountableOwnerType: "user",
			accountableOwnerId: "person-1",
			type: "one_time",
		});
		expect(created).toMatchObject({
			accountableOwnerType: "user",
			accountableOwnerId: "person-1",
			tediId: null,
		});
		await updateObjective(db, created.id, {
			owner: {
				accountableOwnerType: "team",
				accountableOwnerId: "quality",
			},
			updatedAt: "2026-07-17T00:00:00.000Z",
		});
		await updateObjective(db, created.id, {
			title: "An updated goal",
			updatedAt: "2026-07-18T00:00:00.000Z",
		});
		const { data } = await listObjectives(db, {
			orgId: "org-1",
		});
		expect(data).toMatchObject([
			{
				id: created.id,
				accountableOwnerType: "team",
				accountableOwnerId: "quality",
				tediId: null,
			},
		]);
	});

	it("inherits a person-owned goal through a project and a parent Work Item", async () => {
		const { orgId, createdAt } = baseParams;
		const goal = await createObjective(db, {
			id: "goal",
			orgId,
			title: "Ship the timetable",
			type: "one_time",
			accountableOwnerType: "user",
			accountableOwnerId: "person-1",
			createdAt,
		});
		const project = await createProject(db, {
			id: "project",
			orgId,
			key: "PORT",
			name: "Harbor timetable",
			createdAt,
		});
		const epic = await createWorkCase(db, {
			id: "epic",
			orgId,
			projectId: project.id,
			title: "Publish the schedule",
			kind: "delivery",
			accountableOwnerType: "system",
			accountableOwnerId: "tedix",
			openedAt: createdAt,
			now: createdAt,
		});
		expect(epic.objectiveId).toBeNull();

		const now = "2026-07-17T00:00:00.000Z";
		const updated = await updateProject(db, project.id, {
			objectiveId: goal.id,
			updatedAt: now,
		});
		expect(await getWorkCase(db, { orgId, caseId: epic.id })).toMatchObject({
			objectiveId: goal.id,
			version: epic.version,
		});
		expect(
			(await listWorkCases(db, { orgId, projectId: project.id })).data,
		).toMatchObject([{ id: epic.id, objectiveId: goal.id }]);
		const purpose = await resolveWorkItemPurpose(db, {
			orgId,
			now,
			project: updated,
		});
		expect(purpose).toMatchObject({
			objectiveId: goal.id,
			workClass: "objective",
		});
		await expect(
			resolveWorkItemPurpose(db, {
				orgId,
				now,
				parent: { ...purpose, id: "parent", projectId: project.id },
			}),
		).resolves.toEqual(purpose);
	});

	it("auto-applies the first_n(3) gate to a standing objective created without gateConfig", async () => {
		const objective = await createObjective(db, {
			...baseParams,
			id: "obj-1",
			type: "standing",
		});
		expect(objective.gateConfig).toMatchObject({
			autonomyLevel: "supervised",
			gateType: "first_n",
			graduationCriteria: { consecutiveSuccesses: 3 },
			currentStreak: 0,
			lastGraduatedAt: null,
		});
	});

	it("treats an explicit empty {} gateConfig as ungated and applies the default", async () => {
		const objective = await createObjective(db, {
			...baseParams,
			id: "obj-2",
			type: "standing",
			gateConfig: {},
		});
		expect(objective.gateConfig).toMatchObject({ gateType: "first_n" });
	});

	it("never overwrites an explicit gateConfig", async () => {
		const explicit = {
			autonomyLevel: "manual",
			gateType: "always",
			graduationCriteria: { consecutiveSuccesses: 10 },
			currentStreak: 0,
			lastGraduatedAt: null,
		};
		const objective = await createObjective(db, {
			...baseParams,
			id: "obj-3",
			type: "standing",
			gateConfig: explicit,
		});
		expect(objective.gateConfig).toEqual(explicit);
	});

	it("leaves non-standing objectives ungated by default", async () => {
		const oneTime = await createObjective(db, {
			...baseParams,
			id: "obj-4",
			type: "one_time",
		});
		expect(oneTime.gateConfig).toEqual({});
		const reactive = await createObjective(db, {
			...baseParams,
			id: "obj-5",
			type: "reactive",
		});
		expect(reactive.gateConfig).toEqual({});
	});
});

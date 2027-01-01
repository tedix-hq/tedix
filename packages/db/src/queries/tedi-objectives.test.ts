import { readFileSync } from "node:fs";
import { parseGateConfig } from "@tedix/api-contract/contracts/tedi-objectives";
import { eq } from "drizzle-orm";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import type { DbClient } from "../client";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import { withAuditDelivery } from "./audit-delivery-context";
import { createProject, updateProject } from "./projects/crud";
import {
	createObjective,
	deleteObjective,
	getObjectiveById,
	listObjectives,
	readObjectiveGateConfig,
	saveObjectiveGateProgress,
	updateObjective,
} from "./tedi-objectives";
import { createWorkCase } from "./work-items/case-lifecycle";
import { getWorkCase } from "./work-items/case-reads";
import { auditDeliveryOutbox, organizations } from "../schema-pg/tables/access";
import { tediObjectives, tedis } from "../schema-pg/tables/tedis";

const baseParams = {
	orgId: "org-1",
	title: "Keep the MCP app healthy",
	createdAt: "2026-07-16T00:00:00.000Z",
} as const;

it("backfills legacy goal ownership without losing project, Work or task links in D1", () => {
	const migration = "20261208013755_goal-accountable-owner";
	using sqlite = createMigratedSqlite({ beforeMigration: migration });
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

	expect(
		sqlite
			.prepare(
				"SELECT tedi_id, accountable_owner_type, accountable_owner_id FROM tedi_objectives WHERE id='goal'",
			)
			.get(),
	).toMatchObject({
		tedi_id: "tedi",
		accountable_owner_type: "tedi",
		accountable_owner_id: "tedi",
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

describe("tedi objectives", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;

	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		await db.insert(organizations).values([
			{ id: "org-1", name: "Org 1", slug: "org-1" },
			{ id: "org-2", name: "Org 2", slug: "org-2" },
		]);
		await db.insert(tedis).values([
			{
				runtimeProfileId: "fixture-runtime",
				id: "tedi-1",
				organizationId: "org-1",
				name: "Tedi 1",
				slug: "tedi-1",
			},
			{
				runtimeProfileId: "fixture-runtime",
				id: "tedi-2",
				organizationId: "org-1",
				name: "Tedi 2",
				slug: "tedi-2",
			},
		]);
	}, 120_000);

	beforeEach(async () => {
		await db.delete(tediObjectives);
	});

	afterAll(async () => {
		await close?.();
	});

	const assignedObjective = {
		...baseParams,
		tediId: "tedi-1",
		type: "one_time",
	} as const;
	const personOwnedGoal = {
		...baseParams,
		type: "one_time",
		accountableOwnerType: "user",
		accountableOwnerId: "person-1",
	} as const;

	it("scopes objective lists by organization and assigned tedi", async () => {
		await createObjective(db, { ...assignedObjective, id: "matching" });
		await createObjective(db, {
			...assignedObjective,
			id: "other-tedi",
			tediId: "tedi-2",
		});
		await createObjective(db, {
			...personOwnedGoal,
			id: "other-org",
			orgId: "org-2",
			accountableOwnerId: "person-2",
		});

		const { data, total } = await listObjectives(db, {
			orgId: baseParams.orgId,
		});
		expect(total).toBe(2);
		expect(data.map(({ id }) => id).sort()).toEqual(["matching", "other-tedi"]);
		await expect(
			listObjectives(db, { orgId: baseParams.orgId, tediId: "tedi-1" }),
		).resolves.toMatchObject({ data: [{ id: "matching" }], total: 1 });
	});

	it("scopes reads and progress updates while preserving retired domain history", async () => {
		const { id, orgId } = await createObjective(db, {
			...assignedObjective,
			id: "old-domains",
		});
		await db
			.update(tediObjectives)
			.set({ linkedDomains: ["historical"] })
			.where(eq(tediObjectives.id, id));
		const heartbeat = {
			progress: { step: 2 },
			updatedAt: "2026-11-02T00:00:00.000Z",
		};

		expect(await getObjectiveById(db, id, "org-2")).toBeUndefined();
		await updateObjective(db, id, heartbeat, orgId);
		await expect(
			updateObjective(db, id, { ...heartbeat, progress: { step: 3 } }, "org-2"),
		).resolves.toBeUndefined();

		const current = await getObjectiveById(db, id, orgId);
		expect(current).toMatchObject(heartbeat);
		expect(current).not.toHaveProperty("linkedDomains");
		await expect(
			db
				.select({ linkedDomains: tediObjectives.linkedDomains })
				.from(tediObjectives)
				.where(eq(tediObjectives.id, id)),
		).resolves.toEqual([{ linkedDomains: ["historical"] }]);
	});

	it("keeps independent progress writes and rejects concurrent measurement overwrites", async () => {
		const { id, orgId, metric } = await createObjective(db, {
			...personOwnedGoal,
			id: "measured-goal",
		});
		expect(metric).toBeNull();
		const updatedAt = "2026-11-09T00:00:00.000Z";
		const plan = {
			baseline: 0,
			baselineDate: "2026-11-02",
			target: 20,
			targetDate: "2026-11-30",
			unit: "orders",
			source: "https://example.test/orders",
		};
		const write = (target: number) =>
			updateObjective(
				db,
				id,
				{
					updatedAt,
					metricWrite: {
						expectedRevision: null,
						metric: {
							revision: crypto.randomUUID(),
							plan: { ...plan, target },
							readings: [],
						},
					},
				},
				orgId,
			);
		const winners = (await Promise.all([write(20), write(30)])).filter(Boolean);
		expect(winners).toHaveLength(1);
		expect(
			await updateObjective(
				db,
				id,
				{ updatedAt, progress: { step: 2 } },
				orgId,
			),
		).toMatchObject({ progress: { step: 2 }, metric: winners[0]?.metric });
	});

	it("queues an audit event only for the winning gate update", async () => {
		const objective = await createObjective(db, {
			...assignedObjective,
			id: "goal-promotion",
			type: "standing",
		});
		expect(objective.gateConfig).toMatchObject({
			autonomyLevel: "supervised",
			gateType: "first_n",
			graduationCriteria: { consecutiveSuccesses: 3 },
		});
		const snapshot = await readObjectiveGateConfig(
			db,
			objective.orgId,
			objective.id,
		);
		const input = {
			id: objective.id,
			orgId: objective.orgId,
			snapshot: snapshot!.snapshot,
			gateConfig: {
				...parseGateConfig(objective.gateConfig),
				autonomyLevel: "autonomous" as const,
			},
			updatedAt: baseParams.createdAt,
			graduation: {
				rationaleRecordId: "rationale-1",
				previousLevel: "supervised" as const,
			},
		};
		await withAuditDelivery({}, async () => {
			expect(await saveObjectiveGateProgress(db, input)).toBe(true);
			expect(
				await saveObjectiveGateProgress(db, {
					...input,
					gateConfig: { ...input.gateConfig, currentStreak: 1 },
				}),
			).toBe(false);
		});
		expect((await getObjectiveById(db, objective.id))?.gateConfig).toEqual(
			input.gateConfig,
		);
		const rows = await db
			.select()
			.from(auditDeliveryOutbox)
			.where(eq(auditDeliveryOutbox.resourceId, objective.id));
		expect(rows).toMatchObject([
			{
				action: "tedi_objective.autonomy_graduated",
				metadata: { previousLevel: "supervised", newLevel: "autonomous" },
			},
		]);
	});

	it("retires rather than deleting an objective anchor", async () => {
		await createObjective(db, {
			...assignedObjective,
			id: "obj-retire",
		});
		const retiredAt = "2026-07-20T00:00:00.000Z";
		expect(await deleteObjective(db, "obj-retire", retiredAt)).toBe(true);
		expect(await getObjectiveById(db, "obj-retire")).toMatchObject({
			status: "failed",
			completedAt: retiredAt,
		});
		const list = await listObjectives(db, { orgId: baseParams.orgId });
		expect(list).toMatchObject({ data: [], total: 0 });
	});

	it("persists and reassigns a goal with no assigned tedi", async () => {
		const { id } = await createObjective(db, {
			...personOwnedGoal,
			id: "owned-goal",
		});
		expect(await getObjectiveById(db, id)).toMatchObject({
			accountableOwnerType: "user",
			accountableOwnerId: "person-1",
			tediId: null,
		});
		await updateObjective(db, id, {
			owner: {
				accountableOwnerType: "team",
				accountableOwnerId: "quality",
			},
			updatedAt: "2026-07-17T00:00:00.000Z",
		});
		await updateObjective(db, id, {
			title: "An updated goal",
			updatedAt: "2026-07-18T00:00:00.000Z",
		});
		expect(await getObjectiveById(db, id)).toMatchObject({
			accountableOwnerType: "team",
			accountableOwnerId: "quality",
			tediId: null,
		});
	});

	it("links an existing work group to the project's new goal without changing its version", async () => {
		const { orgId, createdAt } = baseParams;
		const goal = await createObjective(db, { ...personOwnedGoal, id: "goal" });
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
		await updateProject(db, project, {
			objectiveId: goal.id,
			updatedAt: "2026-07-17T00:00:00.000Z",
		});
		expect(await getWorkCase(db, { orgId, caseId: epic.id })).toMatchObject({
			objectiveId: goal.id,
			version: epic.version,
		});
	});

	it("defaults an explicitly empty standing gate to first_n(3)", async () => {
		const objective = await createObjective(db, {
			...assignedObjective,
			id: "default-gate",
			type: "standing",
			gateConfig: {},
		});
		expect(objective.gateConfig).toMatchObject({
			gateType: "first_n",
			graduationCriteria: { consecutiveSuccesses: 3 },
		});
	});

	it("never overwrites an explicit gateConfig", async () => {
		const explicit = {
			autonomyLevel: "manual",
			gateType: "always",
			graduationCriteria: { consecutiveSuccesses: 10, minComplexity: 2 },
			currentStreak: 0,
			lastGraduatedAt: null,
		};
		const objective = await createObjective(db, {
			...assignedObjective,
			id: "obj-3",
			type: "standing",
			gateConfig: explicit,
		});
		expect(objective.gateConfig).toEqual(explicit);
	});

	it.each(["one_time", "reactive"] as const)(
		"leaves %s objectives ungated by default",
		async (type) => {
			const objective = await createObjective(db, {
				...assignedObjective,
				id: "ungated",
				type,
			});
			expect(objective.gateConfig).toEqual({});
		},
	);
});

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
import {
	createObjective,
	deleteObjective,
	getObjectiveById,
	listObjectives,
	topActiveObjectiveQuery,
	updateObjective,
} from "./tedi-objectives";

const baseParams = {
	tediId: "tedi-1",
	orgId: "org-1",
	title: "Keep the MCP app healthy",
	createdAt: "2026-07-16T00:00:00.000Z",
} as const;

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

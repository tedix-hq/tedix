import { fileURLToPath } from "node:url";
import { aliasedTable } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { readMarks as d1ReadMarks } from "../schema/read-marks";
import { createFact, getFactById } from "./memory-graph/facts";
import { decayConfidence } from "./memory-graph/fact-lifecycle";
import { getMemoryHealthFindings } from "./memory-graph/health-findings";
import {
	clearReadMarkCache,
	freshReadMarkExists,
	getReadMarkDates,
	markRowsRead,
} from "./read-marks";

const DAY = new Date("2026-11-25T12:00:00.000Z");

for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			const parents =
				"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1'),('org-2','Other','org-2')";
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				sqlite.exec(parents);
				db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
				close = () => sqlite.close();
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
				await fixture.engine.exec(parents);
			}
		});
		afterAll(async () => {
			await close?.();
		});
		beforeEach(() => clearReadMarkCache());

		it("writes and looks up chunked distinct IDs within the D1 parameter limit", async () => {
			const ids = Array.from({ length: 121 }, (_, i) => `skill-${i}`);
			await markRowsRead(db, "org-1", "skill", [...ids, ids[0]!, ""], {
				now: DAY,
			});
			const marks = await getReadMarkDates(db, "org-1", "skill", [
				...ids,
				"missing",
			]);
			expect(marks.size).toBe(ids.length);
			expect([...marks.values()].every((date) => date === "2026-11-25")).toBe(
				true,
			);
			expect(await getReadMarkDates(db, "org-1", "skill", [])).toEqual(
				new Map(),
			);
		});

		it("does not rewrite on the same day across isolates, moves forward and never backward", async () => {
			const readMarks = aliasedTable(coreTable(db, d1ReadMarks), "marks");
			const write = (now: string) =>
				markRowsRead(db, "org-1", "output", ["daily"], { now: new Date(now) });
			await write("2026-11-20T00:00:00.000Z");
			await write(DAY.toISOString());
			clearReadMarkCache();
			await write("2026-11-25T23:59:00.000Z");
			await write("2026-11-22T00:00:00.000Z");
			expect(
				await db
					.select()
					.from(readMarks)
					.where(
						freshReadMarkExists({
							organizationId: "org-1",
							kind: "output",
							rowId: readMarks.rowId,
							sinceDate: "2026-11-25",
						}),
					),
			).toEqual([
				{
					organizationId: "org-1",
					kind: "output",
					rowId: "daily",
					lastReadOn: "2026-11-25",
					updatedAt: DAY.toISOString(),
				},
			]);
			expect(
				await db
					.select()
					.from(readMarks)
					.where(
						freshReadMarkExists({
							organizationId: "org-1",
							kind: "output",
							rowId: readMarks.rowId,
							sinceDate: "2026-11-26",
						}),
					),
			).toEqual([]);
		});

		it("scopes writes, cache and lookups by organization and kind", async () => {
			await markRowsRead(db, "org-1", "skill", ["same-id"], { now: DAY });
			expect(
				(await getReadMarkDates(db, "org-2", "skill", ["same-id"])).size,
			).toBe(0);
			expect(
				(await getReadMarkDates(db, "org-1", "lesson", ["same-id"])).size,
			).toBe(0);
			await markRowsRead(db, "org-2", "skill", ["same-id"], { now: DAY });
			await markRowsRead(db, "org-1", "lesson", ["same-id"], { now: DAY });
			expect(
				(await getReadMarkDates(db, "org-2", "skill", ["same-id"])).get(
					"same-id",
				),
			).toBe("2026-11-25");
			expect(
				(await getReadMarkDates(db, "org-1", "lesson", ["same-id"])).get(
					"same-id",
				),
			).toBe("2026-11-25");
		});

		it("swallows a failed chunk, caches only successful chunks and retries the rest", async () => {
			const ids = Array.from({ length: 31 }, (_, i) => `retry-${i}`);
			const insert = db.insert.bind(db);
			const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
			const spy = vi.spyOn(db, "insert");
			spy.mockImplementationOnce(insert).mockImplementationOnce(() => {
				throw new Error("write unavailable");
			});
			try {
				await expect(
					markRowsRead(db, "org-1", "policy_pack", ids, { now: DAY }),
				).resolves.toBeUndefined();
				expect(
					(await getReadMarkDates(db, "org-1", "policy_pack", ids)).size,
				).toBe(15);
				expect(warning).toHaveBeenCalledOnce();
				spy.mockClear();
				await markRowsRead(db, "org-1", "policy_pack", ids, { now: DAY });
				expect(spy).toHaveBeenCalledTimes(2);
				expect(
					(await getReadMarkDates(db, "org-1", "policy_pack", ids)).size,
				).toBe(31);
			} finally {
				spy.mockRestore();
				warning.mockRestore();
			}
		});

		it("protects read lessons from decay and unused findings without cross-tenant protection", async () => {
			const scope = { organizationId: "org-1" };
			const old = "2024-01-01T00:00:00.000Z";
			for (const id of ["read-lesson", "foreign-mark", "wrong-kind"])
				await createFact(db, {
					id,
					...scope,
					content: id,
					factType: "procedural",
					confidence: 0.8,
					createdAt: old,
					updatedAt: old,
					validFrom: null,
				});
			await markRowsRead(db, "org-1", "lesson", ["read-lesson"]);
			await markRowsRead(db, "org-2", "lesson", ["foreign-mark"]);
			await markRowsRead(db, "org-1", "skill", ["wrong-kind"]);
			const unused = (await getMemoryHealthFindings(db, scope)).findings.find(
				(f) => f.kind === "unused",
			)!;
			expect(unused.count).toBe(2);
			expect(unused.samples.map((s) => s.factId).sort()).toEqual([
				"foreign-mark",
				"wrong-kind",
			]);
			expect(
				await decayConfidence(db, scope, 0.99, 0.1, {
					factIds: ["read-lesson", "foreign-mark", "wrong-kind"],
				}),
			).toBe(2);
			expect((await getFactById(db, scope, "read-lesson"))?.confidence).toBe(
				0.8,
			);
			expect(
				(await getFactById(db, scope, "foreign-mark"))?.confidence,
			).toBeLessThan(0.8);
		});
	});

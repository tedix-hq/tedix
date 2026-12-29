import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { type DbClient } from "../client";
import { readMarks } from "../schema-pg/tables/work-interactions";

import { createMigratedPostgres } from "../test/test-postgres";

import { decayConfidence } from "./memory-graph/fact-lifecycle";
import { createFact, getFactById } from "./memory-graph/facts";
import { getMemoryHealthFindings } from "./memory-graph/health-findings";
import {
	clearReadMarkCache,
	freshReadMarkExists,
	getReadMarkDates,
	markRowsRead,
} from "./read-marks";

const DAY = new Date("2026-11-25T12:00:00.000Z");

describe("Postgres read marks", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	beforeAll(async () => {
		const parents =
			"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1'),('org-2','Other','org-2')";
		{
			const fixture = await createMigratedPostgres();
			db = fixture.db;
			close = fixture.close;
			await fixture.engine.exec(parents);
		}
	});
	afterAll(async () => {
		await close?.();
	});
	beforeEach(() => clearReadMarkCache());

	it("does not rewrite on the same day across isolates, moves forward and never backward", async () => {
		const write = (now: string) =>
			markRowsRead(db, "org-1", "output", ["daily"], { now: new Date(now) });
		await write("2026-11-20T00:00:00.000Z");
		await write(DAY.toISOString());
		clearReadMarkCache();
		await write("2026-11-25T23:59:00.000Z");
		await write("2026-11-22T00:00:00.000Z");
		const freshMarks = (sinceDate: string) =>
			db
				.select({ updatedAt: readMarks.updatedAt })
				.from(readMarks)
				.where(
					freshReadMarkExists({
						organizationId: "org-1",
						kind: "output",
						rowId: readMarks.rowId,
						sinceDate,
					}),
				);
		expect(await freshMarks("2026-11-25")).toEqual([
			{ updatedAt: DAY.toISOString() },
		]);
		expect(await freshMarks("2026-11-26")).toEqual([]);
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

	it("writes a batch again after a failed write and never twice after a good one", async () => {
		const ids = Array.from({ length: 121 }, (_, i) => `retry-${i}`);
		const input = [...ids, ids[0]!, ""];
		const write = () =>
			markRowsRead(db, "org-1", "policy_pack", input, { now: DAY });
		const read = () =>
			getReadMarkDates(db, "org-1", "policy_pack", [...input, "missing"]);
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		const spy = vi.spyOn(db, "insert").mockImplementationOnce(() => {
			throw new Error("write unavailable");
		});
		try {
			await write();
			expect(await read()).toEqual(new Map());
			await write();
			expect(await read()).toEqual(
				new Map(ids.map((id) => [id, "2026-11-25"])),
			);
			spy.mockClear();
			await write();
			expect(spy).not.toHaveBeenCalled();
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
				visibility: "org",
				createdAt: old,
				updatedAt: old,
				validFrom: null,
			});
		await markRowsRead(db, "org-1", "lesson", ["read-lesson"]);
		await markRowsRead(db, "org-2", "lesson", ["foreign-mark"]);
		await markRowsRead(db, "org-1", "skill", ["wrong-kind"]);
		const unused = (
			await getMemoryHealthFindings(db, scope, { userIds: [] })
		).findings.find((f) => f.kind === "unused")!;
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
		expect((await getFactById(db, scope, "read-lesson"))?.confidence).toBe(0.8);
		expect(
			(await getFactById(db, scope, "foreign-mark"))?.confidence,
		).toBeLessThan(0.8);
	});
});

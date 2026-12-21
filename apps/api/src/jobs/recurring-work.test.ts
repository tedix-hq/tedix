import { describe, expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { fileRecurringWork } from "./recurring-work";

const ORG = "org-fictional-books";

async function fixture(recurringWork: unknown[]) {
	const pg = await migratedCoreFixture();
	await pg.engine.query(
		"INSERT INTO organizations(id,name,slug) VALUES($1,'Fictional Books','fictional-books')",
		[ORG],
	);
	await pg.engine.query(
		`INSERT INTO projects(id,org_id,key,name,status,metadata,created_at) VALUES
		 ('project-books',$1,'books','Books','active',$2,'2026-09-01T00:00:00.000Z'),
		 ('project-plain',$1,'plain','Plain','active','{}','2026-09-01T00:00:00.000Z')`,
		[ORG, JSON.stringify({ recurringWork })],
	);
	return pg;
}

const receipts = {
	key: "meal-receipts",
	title: "Meal receipts {month}",
	description: "Collect the month's meal receipts.",
	doneWhen: "Every receipt has an occasion and guests.",
	owner: { type: "tedi", id: "tedi-books" },
	cadence: "monthly",
	dayOfMonth: 3,
};

describe("recurring work", () => {
	it("files one item per template and month, never twice", async () => {
		const { engine, db } = await fixture([receipts]);
		const early = await fileRecurringWork(
			db,
			new Date("2026-11-02T10:00:00.000Z"),
		);
		expect(early).toEqual({ filed: 0, existing: 0, failed: 0 });

		const first = await fileRecurringWork(
			db,
			new Date("2026-11-03T10:00:00.000Z"),
		);
		const again = await fileRecurringWork(
			db,
			new Date("2026-11-20T10:00:00.000Z"),
		);
		expect(first).toEqual({ filed: 1, existing: 0, failed: 0 });
		expect(again).toEqual({ filed: 0, existing: 1, failed: 0 });

		const { rows } = await engine.query(
			"SELECT title, description, disposition, project_id, accountable_owner_type, accountable_owner_id, source_intent_id, work_class FROM work_items",
		);
		expect(rows).toEqual([
			{
				title: "Meal receipts November 2026",
				description:
					"Collect the month's meal receipts.\n\nDone when: Every receipt has an occasion and guests.",
				disposition: "proposed",
				project_id: "project-books",
				accountable_owner_type: "tedi",
				accountable_owner_id: "tedi-books",
				source_intent_id: "recurring:project-books:meal-receipts:2026-11",
				work_class: "maintenance",
			},
		]);

		const next = await fileRecurringWork(
			db,
			new Date("2026-12-05T10:00:00.000Z"),
		);
		expect(next.filed).toBe(1);
		expect(
			(await engine.query("SELECT title FROM work_items ORDER BY title")).rows,
		).toEqual([
			{ title: "Meal receipts December 2026" },
			{ title: "Meal receipts November 2026" },
		]);
	});

	it("files the last project when more than one page declare recurring work", async () => {
		const { engine, db } = await fixture([receipts]);
		const disabled = JSON.stringify({
			recurringWork: [{ ...receipts, enabled: false }],
		});
		await engine.query(
			`INSERT INTO projects(id,org_id,key,name,status,metadata,created_at)
			 SELECT 'a-' || lpad(n::text, 3, '0'),$1,'a-' || n,'A ' || n,'active',$2,'2026-09-01T00:00:00.000Z'
			 FROM generate_series(0, 499) AS n`,
			[ORG, disabled],
		);
		const result = await fileRecurringWork(
			db,
			new Date("2026-11-03T10:00:00.000Z"),
		);
		expect(result).toEqual({ filed: 1, existing: 0, failed: 0 });
		expect(
			(await engine.query("SELECT project_id FROM work_items")).rows,
		).toEqual([{ project_id: "project-books" }]);
	});

	it("files templates saved with the old priority scale and skips only a broken one", async () => {
		const { engine, db } = await fixture([
			{ ...receipts, priority: "medium" },
			{ ...receipts, key: "broken", dayOfMonth: 40 },
		]);
		const counts = await fileRecurringWork(
			db,
			new Date("2026-11-03T10:00:00.000Z"),
		);
		expect(counts).toEqual({ filed: 1, existing: 0, failed: 1 });
		expect(
			(await engine.query("SELECT title, priority_level FROM work_items")).rows,
		).toEqual([
			{ title: "Meal receipts November 2026", priority_level: "normal" },
		]);
	});
});

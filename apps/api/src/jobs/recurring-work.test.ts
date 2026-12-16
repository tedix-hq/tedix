import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { fileRecurringWork } from "./recurring-work";

const ORG = "org-fictional-books";

function fixture(recurringWork: unknown[]) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare("INSERT INTO organizations(id,name,slug) VALUES(?,?,?)")
		.run(ORG, "Fictional Books", "fictional-books");
	sqlite
		.prepare(
			"INSERT INTO projects(id,org_id,key,name,status,metadata,created_at) VALUES(?,?,?,?,?,?,?)",
		)
		.run(
			"project-books",
			ORG,
			"books",
			"Books",
			"active",
			JSON.stringify({ recurringWork }),
			"2026-09-01T00:00:00.000Z",
		);
	sqlite
		.prepare(
			"INSERT INTO projects(id,org_id,key,name,status,metadata,created_at) VALUES(?,?,?,?,?,?,?)",
		)
		.run(
			"project-plain",
			ORG,
			"plain",
			"Plain",
			"active",
			"{}",
			"2026-09-01T00:00:00.000Z",
		);
	return { sqlite, db: createDbClient(createD1Facade(sqlite)) };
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
		const { sqlite, db } = fixture([receipts]);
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

		const rows = sqlite
			.prepare(
				"SELECT title, description, disposition, project_id, accountable_owner_type, accountable_owner_id, source_intent_id, work_class FROM work_items",
			)
			.all();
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
			sqlite.prepare("SELECT title FROM work_items ORDER BY title").all(),
		).toEqual([
			{ title: "Meal receipts December 2026" },
			{ title: "Meal receipts November 2026" },
		]);
	});

	it("files the last project when more than one page declare recurring work", async () => {
		const { sqlite, db } = fixture([receipts]);
		const insert = sqlite.prepare(
			"INSERT INTO projects(id,org_id,key,name,status,metadata,created_at) VALUES(?,?,?,?,?,?,?)",
		);
		const disabled = JSON.stringify({
			recurringWork: [{ ...receipts, enabled: false }],
		});
		for (let i = 0; i < 500; i++) {
			const n = String(i).padStart(3, "0");
			insert.run(
				`a-${n}`,
				ORG,
				`a-${n}`,
				`A ${n}`,
				"active",
				disabled,
				"2026-09-01T00:00:00.000Z",
			);
		}
		const result = await fileRecurringWork(
			db,
			new Date("2026-11-03T10:00:00.000Z"),
		);
		expect(result).toEqual({ filed: 1, existing: 0, failed: 0 });
		expect(sqlite.prepare("SELECT project_id FROM work_items").all()).toEqual([
			{ project_id: "project-books" },
		]);
	});

	it("files templates saved with the old priority scale and skips only a broken one", async () => {
		const { sqlite, db } = fixture([
			{ ...receipts, priority: "medium" },
			{ ...receipts, key: "broken", dayOfMonth: 40 },
		]);
		const counts = await fileRecurringWork(
			db,
			new Date("2026-11-03T10:00:00.000Z"),
		);
		expect(counts).toEqual({ filed: 1, existing: 0, failed: 1 });
		expect(
			sqlite.prepare("SELECT title, priority_level FROM work_items").all(),
		).toEqual([
			{ title: "Meal receipts November 2026", priority_level: "normal" },
		]);
	});
});

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { fileRecurringWork, recurringWorkPeriod } from "./recurring-work";

const ORG = "org-fictional-books";

function fixture(recurringWork: unknown[], withObjective = false) {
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
	if (withObjective) {
		sqlite
			.prepare(
				"INSERT INTO tedi_objectives(id,org_id,tedi_id,title,status,created_at,accountable_owner_type,accountable_owner_id) VALUES(?,?,?,?,?,?,'tedi','tedi-books')",
			)
			.run(
				"objective-books",
				ORG,
				"tedi-books",
				"Keep books current",
				"active",
				"2026-09-01T00:00:00.000Z",
			);
		sqlite
			.prepare("UPDATE projects SET objective_id = ? WHERE id = ?")
			.run("objective-books", "project-books");
	}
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

afterEach(() => vi.restoreAllMocks());

describe("recurring work", () => {
	it("keeps maintenance within its purpose window, including 31-day months", async () => {
		const { sqlite, db } = fixture([{ ...receipts, dayOfMonth: 1 }]);
		expect(
			await fileRecurringWork(db, new Date("2027-01-01T00:00:00Z")),
		).toEqual({ filed: 1, existing: 0, failed: 0 });
		expect(
			sqlite
				.prepare(
					"SELECT purpose_exception_expires_at, start_at FROM work_items",
				)
				.get(),
		).toEqual({
			purpose_exception_expires_at: "2027-01-31T00:00:00.000Z",
			start_at: null,
		});
	});

	it("does not file deferred maintenance whose purpose would expire before its start", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const { sqlite, db } = fixture([{ ...receipts, startMonthOffset: 2 }]);
		expect(
			await fileRecurringWork(db, new Date("2026-11-03T00:00:00Z")),
		).toEqual({ filed: 0, existing: 0, failed: 1 });
		expect(
			sqlite.prepare("SELECT COUNT(*) AS count FROM work_items").get(),
		).toEqual({ count: 0 });
	});

	it("starts after the manually filed periods and defers work to the next month", async () => {
		const { sqlite, db } = fixture(
			[
				{
					...receipts,
					firstPeriod: "2026-12",
					startMonthOffset: 1,
					startDayOffset: 0,
					description: "Collect receipts for {month}.",
					doneWhen: "Reconcile {month}.",
				},
			],
			true,
		);
		expect(
			await fileRecurringWork(db, new Date("2026-11-30T23:00:00Z")),
		).toEqual({ filed: 0, existing: 0, failed: 0 });
		expect(
			await fileRecurringWork(db, new Date("2026-12-03T00:00:00Z")),
		).toEqual({ filed: 1, existing: 0, failed: 0 });
		expect(
			sqlite
				.prepare(
					"SELECT title, description, start_at, purpose_exception_expires_at FROM work_items",
				)
				.get(),
		).toEqual({
			title: "Meal receipts December 2026",
			description:
				"Collect receipts for December 2026.\n\nDone when: Reconcile December 2026.",
			start_at: "2027-01-01T00:00:00.000Z",
			purpose_exception_expires_at: null,
		});
		expect(
			await fileRecurringWork(db, new Date("2026-12-31T23:59:00Z")),
		).toEqual({ filed: 0, existing: 1, failed: 0 });
	});

	it.each(["2027-02", "2028-02"])(
		"uses calendar months and day offsets for %s",
		async (period) => {
			const { sqlite, db } = fixture(
				[{ ...receipts, startMonthOffset: 1, startDayOffset: 2 }],
				true,
			);
			await fileRecurringWork(db, new Date(`${period}-03T00:00:00Z`));
			expect(sqlite.prepare("SELECT start_at FROM work_items").get()).toEqual({
				start_at: `${period.slice(0, 4)}-03-03T00:00:00.000Z`,
			});
		},
	);

	it("is due from its day of the month", () => {
		expect(
			recurringWorkPeriod(new Date("2026-11-02T23:00:00.000Z"), 3),
		).toBeNull();
		expect(
			recurringWorkPeriod(new Date("2026-11-03T00:00:00.000Z"), 3),
		).toEqual({
			key: "2026-11",
			label: "November 2026",
			endsAt: "2026-12-01T00:00:00.000Z",
		});
	});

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

	it("skips disabled templates and counts invalid metadata", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const disabled = fixture([{ ...receipts, enabled: false }]);
		expect(
			await fileRecurringWork(
				disabled.db,
				new Date("2026-11-03T10:00:00.000Z"),
			),
		).toEqual({ filed: 0, existing: 0, failed: 0 });
		const invalid = fixture([{ ...receipts, cadence: "weekly" }]);
		expect(
			await fileRecurringWork(invalid.db, new Date("2026-11-03T10:00:00.000Z")),
		).toEqual({ filed: 0, existing: 0, failed: 1 });
		expect(warn).toHaveBeenCalledWith(
			"[recurring-work] project metadata is invalid",
			{ projectId: "project-books" },
		);
	});
});

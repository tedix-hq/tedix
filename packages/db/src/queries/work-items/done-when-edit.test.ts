import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { workCases } from "../../schema/work-factory";
import {
	workAttempts,
	workEvents,
	workItemComments,
	workItems,
} from "../../schema/work-items";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { addWorkCaseNote, getWorkCase, workCaseNotes } from "./cases";
import {
	acceptWorkItem,
	getWorkItemById,
	updateWorkItemSpecification,
} from "./crud";

const actor = { type: "user" as const, id: "owner" };

it("a done-when edit on accepted Work reaches the next read and bumps the version; re-accepting with new text is refused", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(workItems, workEvents, workAttempts, workItemComments, workCases),
	);
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,acceptance_contract) VALUES(?,?,?,?,?,?)",
		)
		.run(
			"w",
			"org",
			"Item",
			"accepted",
			"2026-11-30T00:00:00.000Z",
			JSON.stringify({ version: 1, doneLooksLike: "old" }),
		);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const before = await getWorkItemById(db, "w");

	await expect(
		acceptWorkItem(db, {
			orgId: "org",
			workItemId: "w",
			actor,
			acceptanceContract: { version: 1, doneLooksLike: "new" },
		}),
	).rejects.toThrow("tedix work edit");

	const edited = await updateWorkItemSpecification(db, {
		orgId: "org",
		workItemId: "w",
		actor,
		doneLooksLike: "new",
	});
	const after = await getWorkItemById(db, "w");
	expect(after?.acceptanceContract).toEqual({
		version: 1,
		doneLooksLike: "new",
	});
	expect(edited.version).toBe((before?.version ?? 0) + 1);
	expect(
		sqlite
			.prepare(
				"SELECT payload FROM work_events WHERE event_type='work.specification_updated'",
			)
			.get(),
	).toMatchObject({ payload: expect.stringContaining('"to":"new"') });
});

it("an epic keeps its own comments, oldest first", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(schemaDdl(workCases));
	sqlite
		.prepare(
			"INSERT INTO work_cases(id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES('c','org','Epic','x','investigating','user','u','t','t')",
		)
		.run();
	const db = createDbQueryClient(createD1Facade(sqlite));
	for (const body of ["first", "second"])
		await addWorkCaseNote(db, {
			orgId: "org",
			caseId: "c",
			note: {
				id: crypto.randomUUID(),
				authorType: "user",
				authorId: "u",
				body,
				createdAt: "2026-11-30T00:00:00.000Z",
			},
		});
	expect(
		workCaseNotes(await getWorkCase(db, { orgId: "org", caseId: "c" })).map(
			(note) => note.body,
		),
	).toEqual(["first", "second"]);
});

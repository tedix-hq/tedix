import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { addWorkCaseNote, getWorkCase, workCaseNotes } from "./cases";
import {
	acceptWorkItem,
	getWorkItemById,
	updateWorkItemSpecification,
} from "./crud";

const actor = { type: "user" as const, id: "owner" };

it("a done-when edit on accepted Work reaches the next read and bumps the version; re-accepting with new text is refused", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,acceptance_contract,admission_spec_revision) VALUES(?,?,?,?,?,?,'test')",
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
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status) VALUES('m','org','u','u-sub','u@example.test','owner','active')",
		)
		.run();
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

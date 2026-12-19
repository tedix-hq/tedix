import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { addWorkCaseNote, workCaseNotes } from "./case-notes";
import { getWorkCase } from "./case-reads";
import { acceptWorkItem } from "./work-item-accept";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { taskContractRefusal } from "./task-contract";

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

it("an owner's deadline renewal frees a delegated child whose parent run ended", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const terms = {
		version: 2,
		goal: "Do it",
		successCriterion: [{ path: ["ok"], equals: true }],
		budget: { maxTokens: 0, maxCostUsd: 0 },
		remainingDepth: 0,
		errorAllowance: 0,
		returnFormat: {
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
			additionalProperties: false,
		},
		deadline: "2026-12-01T00:00:00.000Z",
	};
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,acceptance_contract,metadata,parent_work_item_id,admission_spec_revision) VALUES(?,?,?,?,?,?,?,?,'test')",
		)
		.run(
			"child",
			"org",
			"Child",
			"accepted",
			"2026-11-30T00:00:00.000Z",
			JSON.stringify({
				version: 1,
				doneLooksLike: "Do it",
				taskContract: terms,
			}),
			JSON.stringify({ childDelegation: { parentAttemptId: "gone" } }),
			"parent",
		);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const now = "2026-12-10T00:00:00.000Z";
	expect(
		await taskContractRefusal(db, (await getWorkItemById(db, "child"))!, now),
	).toBe("Task deadline elapsed");

	await updateWorkItemSpecification(db, {
		orgId: "org",
		workItemId: "child",
		actor,
		taskContractDeadline: "2026-12-17T00:00:00.000Z",
		adoptChildDelegation: true,
		updatedAt: now,
	});
	const renewed = (await getWorkItemById(db, "child"))!;
	expect(await taskContractRefusal(db, renewed, now)).toBeUndefined();
	expect(renewed.acceptanceContract?.taskContract?.deadline).toBe(
		"2026-12-17T00:00:00.000Z",
	);
	expect(renewed.metadata).toMatchObject({
		ownerAdoptedDelegation: { parentAttemptId: "gone", adoptedBy: "owner" },
	});
	expect(renewed.metadata?.childDelegation).toBeUndefined();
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

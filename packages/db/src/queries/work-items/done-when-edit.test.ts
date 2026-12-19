import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { addWorkCaseNote, workCaseNotes } from "./case-notes";
import { getWorkCase } from "./case-reads";
import { acceptWorkItem } from "./work-item-accept";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { taskContractRefusal } from "./task-contract";

const actor = { type: "user" as const, id: "owner" };

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org')",
	);
	return { db, engine };
}

it("a done-when edit on accepted Work reaches the next read and bumps the version; re-accepting with new text is refused", async () => {
	const { db, engine } = await fixture();
	await engine.query(
		`INSERT INTO work_items(id,org_id,title,disposition,created_at,acceptance_contract,admission_spec_revision)
		VALUES ('w','org','Item','accepted','2026-11-30T00:00:00.000Z',$1,'test')`,
		[{ version: 1, doneLooksLike: "old" }],
	);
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
		(
			await engine.query(
				"SELECT payload FROM work_events WHERE event_type='work.specification_updated'",
			)
		).rows,
	).toMatchObject([{ payload: { doneLooksLike: { from: "old", to: "new" } } }]);
});

it("an owner's deadline renewal frees a delegated child whose parent run ended", async () => {
	const { db, engine } = await fixture();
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
	await engine.exec(`
		INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision)
		VALUES ('parent','org','Parent','accepted','2026-11-30T00:00:00.000Z','test');
	`);
	await engine.query(
		`INSERT INTO work_items(id,org_id,title,disposition,created_at,acceptance_contract,metadata,parent_work_item_id,admission_spec_revision)
		VALUES ('child','org','Child','accepted','2026-11-30T00:00:00.000Z',$1,$2,'parent','test')`,
		[
			{ version: 1, doneLooksLike: "Do it", taskContract: terms },
			{ childDelegation: { parentAttemptId: "gone" } },
		],
	);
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
	const { db, engine } = await fixture();
	await engine.exec(`
		INSERT INTO users(id,email) VALUES ('u','u@example.test');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status)
		VALUES ('m','org','u','u-sub','u@example.test','owner','active');
		INSERT INTO work_cases(id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at)
		VALUES ('c','org','Epic','x','investigating','user','u','2026-11-29T00:00:00.000Z','2026-11-29T00:00:00.000Z');
	`);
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

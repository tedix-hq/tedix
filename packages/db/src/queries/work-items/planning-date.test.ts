import { expect, it, onTestFinished } from "vite-plus/test";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { createMigratedPostgres } from "../../test/test-postgres";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug)
		VALUES ('org','Org','org'), ('other','Other','other');
	`);
	return { db, engine };
}

it("fences date updates, preserves omitted dates and audits clearing without lifecycle changes", async () => {
	const { db, engine } = await fixture();
	await engine.exec(
		"INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision) VALUES('work','org','Plan','proposed','2026-10-01T00:00:00.000Z','test')",
	);
	const input = {
		orgId: "org",
		workItemId: "work",
		actor: { type: "user" as const, id: "owner" },
	};
	const updated = await updateWorkItemSpecification(db, {
		...input,
		expectedWorkItemVersion: 1,
		dueDate: "2026-10-20",
		deadline: "2026-10-20",
	});
	expect(updated.dueDate).toBe("2026-10-20");
	expect(updated.deadline).toBe("2026-10-20");
	expect(updated.disposition).toBe("proposed");
	await expect(
		updateWorkItemSpecification(db, {
			...input,
			expectedWorkItemVersion: 1,
			dueDate: "2026-11-20",
		}),
	).rejects.toThrow();
	await expect(
		updateWorkItemSpecification(db, {
			...input,
			orgId: "other",
			dueDate: null,
		}),
	).rejects.toThrow();
	const preserved = await updateWorkItemSpecification(db, {
		...input,
		title: "Updated plan",
	});
	expect(preserved.dueDate).toBe("2026-10-20");
	expect(preserved.deadline).toBe("2026-10-20");
	const cleared = await updateWorkItemSpecification(db, {
		...input,
		dueDate: null,
		deadline: null,
	});
	expect(cleared.dueDate).toBeNull();
	expect(cleared.deadline).toBeNull();
	expect(cleared.disposition).toBe("proposed");
	expect(
		(await engine.query("SELECT count(*)::int AS count FROM work_events")).rows,
	).toEqual([{ count: 3 }]);
});

it("stores executor selection without losing other metadata and rejects another tenant", async () => {
	const { db, engine } = await fixture();
	await engine.exec(`
		INSERT INTO work_items(id,org_id,title,disposition,created_at,metadata,admission_spec_revision)
		VALUES ('work','org','A task','accepted','2026-10-01T00:00:00.000Z','{"retained":true}','test');
	`);
	const input = {
		orgId: "org",
		workItemId: "work",
		actor: { type: "user" as const, id: "acme-owner" },
		executorReference: { type: "external_agent" as const, id: "codex" },
	};
	const updated = await updateWorkItemSpecification(db, {
		...input,
		expectedWorkItemVersion: 1,
	});
	expect(updated.metadata).toEqual({
		retained: true,
		specificationUpdateId: expect.any(String),
		laneDispatch: null,
		laneDispatchReceiptId: expect.any(String),
		onlyExecutor: true,
	});
	expect(updated).toMatchObject({
		executorType: "external_agent",
		executorId: "codex",
		dispatchState: "ready",
	});
	expect(updated.version).toBe(2);
	await expect(
		updateWorkItemSpecification(db, { ...input, orgId: "other" }),
	).rejects.toThrow();
	await expect(
		updateWorkItemSpecification(db, { ...input, expectedWorkItemVersion: 1 }),
	).rejects.toThrow();
});

it("fences dispatch plans against live Attempts and preserves calendar and metadata", async () => {
	const { db, engine } = await fixture();
	await engine.exec(`
		INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active');
		INSERT INTO work_items(id,org_id,title,disposition,created_at,start_at,metadata,admission_spec_revision)
		VALUES ('work','org','Queued task','accepted','2026-10-01T00:00:00.000Z','2026-10-20','{"executor":"codex","retained":true}','test');
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('admission','org','work',1,'test','tedi','worker','admitted','2026-10-17T20:59:00.000Z','2026-10-17T21:04:00.000Z','2026-10-17T20:59:00.000Z');
		INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
		VALUES ('attempt','admission','work','org','tedi','worker','running',1,'2026-10-17T20:59:00.000Z','2026-10-17T20:59:00.000Z','2026-10-17T21:04:00.000Z');
	`);
	const input = {
		orgId: "org",
		workItemId: "work",
		actor: { type: "tedi" as const, id: "acme-lead" },
		updatedAt: "2026-10-17T21:00:00.000Z",
		laneDispatch: { state: "ready" as const, score: 42 },
	};
	await expect(updateWorkItemSpecification(db, input)).rejects.toThrow();
	expect((await engine.query("SELECT version FROM work_items")).rows).toEqual([
		{ version: 1 },
	]);
	expect((await engine.query("SELECT id FROM work_events")).rows).toEqual([]);
	const updated = await updateWorkItemSpecification(db, {
		...input,
		updatedAt: "2026-10-17T21:05:00.000Z",
		expectedWorkItemVersion: 1,
	});
	expect(updated.metadata).toEqual({
		executor: "codex",
		retained: true,
		specificationUpdateId: expect.any(String),
		laneDispatch: { score: 42 },
		laneDispatchReceiptId: expect.any(String),
	});
	expect(updated.dispatchState).toBe("ready");
	expect(updated.startAt).toBe("2026-10-20");
	await expect(
		updateWorkItemSpecification(db, { ...input, orgId: "other" }),
	).rejects.toThrow();
	await expect(
		updateWorkItemSpecification(db, { ...input, expectedWorkItemVersion: 1 }),
	).rejects.toThrow();
});

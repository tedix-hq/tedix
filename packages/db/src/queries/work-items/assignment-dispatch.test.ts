import { expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { workItems } from "../../schema/work-items";
import { createMigratedPostgres } from "../../test/test-postgres";
import { acceptWorkItem } from "./work-item-accept";
import { updateWorkItemSpecification } from "./work-item-specification";

const owner = {
	orgId: "org",
	workItemId: "work",
	actor: { type: "user", id: "owner" } as const,
};
const acceptanceContract = {
	version: 1,
	doneLooksLike: "A result is recorded",
} as const;
const readyLaneWork = {
	disposition: "accepted",
	executorType: "external_agent",
	executorId: "codex",
	dispatchState: "ready",
} as const;

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org');
		INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('project','org','P','Default','2026-10-18');
	`);
	const seed = (overrides: Partial<typeof workItems.$inferInsert> = {}) =>
		db.insert(coreTable(db, workItems)).values({
			id: owner.workItemId,
			orgId: owner.orgId,
			title: "Fictional guide",
			projectId: "project",
			accountableOwnerType: owner.actor.type,
			accountableOwnerId: owner.actor.id,
			createdAt: "2026-10-18T00:00:00.000Z",
			admissionSpecRevision: "test",
			...overrides,
		});
	return { engine, db, seed };
}

it("acceptance routes default coding Work to any lane without releasing holds or replacing assignees", async () => {
	const { engine, db, seed } = await fixture();
	await seed({ workKind: "coding" });
	await seed({ id: "held", workKind: "coding", dispatchState: "held" });
	await seed({
		id: "assigned",
		workKind: "coding",
		executorType: "human",
		executorId: "owner",
	});
	const accept = (workItemId: string) =>
		acceptWorkItem(db, {
			...owner,
			workItemId,
			acceptanceContract,
			applyProjectDispatchDefault: true,
		});
	expect(await accept("work")).toMatchObject({
		executorType: "external_agent",
		executorId: "any-local",
		dispatchState: "ready",
	});
	expect(await accept("held")).toMatchObject({
		executorId: "any-local",
		dispatchState: "held",
	});
	expect(await accept("assigned")).toMatchObject({
		executorType: "human",
		executorId: "owner",
	});
	expect(
		(
			await engine.query(
				"SELECT work_item_id FROM work_item_comments ORDER BY work_item_id",
			)
		).rows,
	).toEqual([{ work_item_id: "assigned" }, { work_item_id: "work" }]);
});

it("records dispatch receipts and assignment events only for successful writes", async () => {
	const { engine, db, seed } = await fixture();
	await seed({
		executorType: "external_agent",
		executorId: "claude-code",
		description: "Bounded brief",
		metadata: { retained: true },
	});
	const accepted = await acceptWorkItem(db, { ...owner, acceptanceContract });
	expect(accepted).toMatchObject({
		description: "Bounded brief",
		dispatchState: "ready",
		metadata: { retained: true },
	});
	const changed = await updateWorkItemSpecification(db, {
		...owner,
		executorReference: { type: "external_agent", id: "codex" },
		expectedWorkItemVersion: accepted.version,
	});
	expect(changed).toMatchObject({
		dispatchState: "ready",
		executorId: "codex",
		metadata: { onlyExecutor: true },
	});
	const routed = await updateWorkItemSpecification(db, {
		...owner,
		executorReference: { type: "external_agent", id: "any-local" },
		expectedWorkItemVersion: changed.version,
	});
	expect(routed.metadata?.onlyExecutor).toBe(false);
	await expect(
		updateWorkItemSpecification(db, {
			...owner,
			executorReference: { type: "external_agent", id: "claude-code" },
			expectedWorkItemVersion: accepted.version,
		}),
	).rejects.toThrow(/Work changed before/);
	const receiptIds = [accepted, changed, routed]
		.map((item) => item.metadata?.laneDispatchReceiptId)
		.sort();
	expect(
		(await engine.query("SELECT id FROM work_item_comments ORDER BY id")).rows,
	).toEqual(receiptIds.map((id) => ({ id })));
	expect(
		(
			await engine.query("SELECT event_type FROM work_events ORDER BY sequence")
		).rows.map((row) => row.event_type),
	).toEqual([
		"work.accepted",
		"work.specification_updated",
		"work.assigned",
		"work.specification_updated",
		"work.assigned",
	]);
});

it("dispatches previously unassigned accepted Work to a human or tedi", async () => {
	const { db, seed } = await fixture();
	for (const executor of ["human", "tedi"] as const) {
		await seed({ id: executor, disposition: "accepted" });
		const updated = await updateWorkItemSpecification(db, {
			...owner,
			workItemId: executor,
			executorReference: { type: executor, id: executor },
		});
		expect(updated).toMatchObject({
			dispatchState: "ready",
			executorType: executor,
			executorId: executor,
		});
	}
});

it("a brief revision releases a runner hold, but proof configuration and coordinator holds stay fenced", async () => {
	const { engine, db, seed } = await fixture();
	await seed(readyLaneWork);
	const reason = "3 runs failed on this version of the task.";
	const held = await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "held", reason },
	});
	const proof = {
		workspaceId: "workspace",
		gadgetId: "gadget",
		revisionId: "app-revision",
		revision: 3,
	};
	const proofUpdate = {
		...owner,
		expectedWorkItemVersion: held.version,
		runtimeAppProof: proof,
	};
	await engine.exec(`
		INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('codex','org','codex','Codex','api_key','fixture-key','system','fixture');
		INSERT INTO external_agent_sessions
			(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
		VALUES ('session','org','codex','codex:session','codex','1','fixture','fixture','1','verified','2026-11-19','2026-11-19');
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
		SELECT 'admission',org_id,id,version,admission_spec_revision,'external_agent','codex','session','codex:session','admitted','2026-11-19','2099-01-01','2026-11-19'
		FROM work_items WHERE id='work';
		INSERT INTO work_attempts
			(id,admission_id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,expires_at,runtime_state)
		VALUES ('active','admission','org','work','external_agent','codex','session','codex:session',1,'2026-11-19','2026-11-19','2099-01-01','running');
	`);
	await expect(updateWorkItemSpecification(db, proofUpdate)).rejects.toThrow(
		/active Attempt/,
	);
	await engine.exec("DELETE FROM work_attempts WHERE id='active'");
	const configured = await updateWorkItemSpecification(db, proofUpdate);
	expect(configured).toMatchObject({
		dispatchState: "held",
		metadata: {
			laneDispatch: { reason },
			artifactRuntimeApp: proof,
		},
	});
	expect(configured.admissionSpecRevision).not.toBe(held.admissionSpecRevision);
	const revised = await updateWorkItemSpecification(db, {
		...owner,
		description: "A repaired brief",
	});
	expect(revised.dispatchState).toBe("ready");
	expect(revised.admissionSpecRevision).not.toBe(
		configured.admissionSpecRevision,
	);
	// A coordinator's hold carries no reason and is left to the coordinator.
	await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "held" },
	});
	const edited = await updateWorkItemSpecification(db, {
		...owner,
		title: "Fictional guide, second edition",
	});
	expect(edited.dispatchState).toBe("held");
	expect(
		(await engine.query("SELECT id FROM work_item_comments")).rows,
	).toEqual([{ id: revised.metadata?.laneDispatchReceiptId }]);
});

it("keeps a coordinator's repository pin on the dispatch plan", async () => {
	const { db, seed } = await fixture();
	await seed(readyLaneWork);
	const pinned = await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "ready", repository: "example/ops" },
	});
	expect(pinned.metadata?.laneDispatch).toEqual({
		repository: "example/ops",
	});
	const cleared = await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "ready" },
	});
	expect(cleared.metadata?.laneDispatch).toBeNull();
});

it("keeps the owner's exact executor+model pin through runner plan edits and fences admission on a pin change", async () => {
	const { db, seed } = await fixture();
	await seed({ ...readyLaneWork, executorId: "any-local" });
	const runner = {
		...owner,
		actor: { type: "external_agent" as const, id: "codex" },
	};
	const pinned = await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "ready", executor: "devin", model: "swe-2" },
	});
	// A runner's hold is bookkeeping: it cannot touch the pin and does not
	// fence admission on a new revision.
	const held = await updateWorkItemSpecification(db, {
		...runner,
		laneDispatch: { state: "held", reason: "Native state is missing" },
	});
	expect(held.dispatchState).toBe("held");
	expect(held.metadata?.laneDispatch).toEqual({
		reason: "Native state is missing",
		executor: "devin",
		model: "swe-2",
	});
	expect(held.admissionSpecRevision).toBe(pinned.admissionSpecRevision);
	const resumed = await updateWorkItemSpecification(db, {
		...runner,
		laneDispatch: { state: "ready" },
	});
	expect(resumed.metadata?.laneDispatch).toEqual({
		executor: "devin",
		model: "swe-2",
	});
	expect(resumed.admissionSpecRevision).toBe(pinned.admissionSpecRevision);
	const moved = await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "ready", executor: "devin", model: "swe-3" },
	});
	expect(moved.metadata?.laneDispatch).toEqual({
		executor: "devin",
		model: "swe-3",
	});
	expect(moved.admissionSpecRevision).not.toBe(pinned.admissionSpecRevision);
	const cleared = await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "ready" },
	});
	expect(cleared.metadata?.laneDispatch).toBeNull();
	expect(cleared.admissionSpecRevision).not.toBe(moved.admissionSpecRevision);
});

it("acceptance renews a lapsed operational purpose window", async () => {
	const { db, seed } = await fixture();
	await seed({
		createdAt: "2026-10-01T00:00:00.000Z",
		workClass: "maintenance",
		purposeExceptionExpiresAt: "2026-10-08T00:00:00.000Z",
	});
	const accepted = await acceptWorkItem(db, {
		...owner,
		acceptanceContract,
		acceptedAt: "2026-10-21T09:00:00.000Z",
	});
	expect(accepted.purposeExceptionExpiresAt).toBe("2026-10-28T09:00:00.000Z");
});

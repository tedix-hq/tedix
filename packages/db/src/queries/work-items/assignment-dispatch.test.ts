import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { workItems } from "../../schema/work-items";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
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

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbQueryClient(createD1Facade(sqlite));
	const seed = (overrides: Partial<typeof workItems.$inferInsert> = {}) =>
		db.insert(workItems).values({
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
	return { sqlite, db, seed };
}

it("acceptance routes default coding Work to any lane without releasing holds or replacing assignees", async () => {
	const { sqlite, db, seed } = fixture();
	sqlite.exec(
		"INSERT INTO projects(id,org_id,key,name,created_at) VALUES('project','org','P','Default','2026-10-18')",
	);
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
		sqlite
			.prepare(
				"SELECT work_item_id FROM work_item_comments ORDER BY work_item_id",
			)
			.all(),
	).toEqual([{ work_item_id: "assigned" }, { work_item_id: "work" }]);
});

it("records dispatch receipts and assignment events only for successful writes", async () => {
	const { sqlite, db, seed } = fixture();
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
		sqlite.prepare("SELECT id FROM work_item_comments ORDER BY id").all(),
	).toEqual(receiptIds.map((id) => ({ id })));
	expect(
		sqlite
			.prepare("SELECT event_type FROM work_events ORDER BY sequence")
			.all()
			.map((row) => row.event_type),
	).toEqual([
		"work.accepted",
		"work.specification_updated",
		"work.assigned",
		"work.specification_updated",
		"work.assigned",
	]);
});

it("dispatches previously unassigned accepted Work to a human or tedi", async () => {
	const { db, seed } = fixture();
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
	const { sqlite, db, seed } = fixture();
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
	// Seed a running Attempt directly; admission is outside this suite.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	sqlite.exec(
		"INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,runtime_state) VALUES('active','org','work','external_agent','codex','session','codex:session',1,'2026-11-19','2026-11-19','running')",
	);
	await expect(updateWorkItemSpecification(db, proofUpdate)).rejects.toThrow(
		/active Attempt/,
	);
	sqlite.exec("DELETE FROM work_attempts WHERE id='active'");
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
	expect(sqlite.prepare("SELECT id FROM work_item_comments").all()).toEqual([
		{ id: revised.metadata?.laneDispatchReceiptId },
	]);
});

it("keeps a coordinator's repository pin on the dispatch plan", async () => {
	const { db, seed } = fixture();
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
	const { db, seed } = fixture();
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
	const { db, seed } = fixture();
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

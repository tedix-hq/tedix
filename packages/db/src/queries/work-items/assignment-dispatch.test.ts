import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import {
	workItems,
	workEvents,
	workAttempts,
	workItemComments,
} from "../../schema/work-items";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { acceptWorkItem, updateWorkItemSpecification } from "./crud";
import { hasActivePurposeContext } from "./purpose";

it("acceptance and reassignment atomically preserve the brief, ready dispatch, and leave one receipt per successful change", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(schemaDdl(workItems, workEvents, workAttempts, workItemComments));
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,description,created_at,metadata,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id) VALUES(?,?,?,?,?,?,'project','user','fictional-owner','external_agent','claude-code')",
		)
		.run(
			"work",
			"org-acme",
			"Fictional guide",
			"Bounded brief",
			"2026-10-18T00:00:00.000Z",
			JSON.stringify({ retained: true }),
		);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const base = {
		orgId: "org-acme",
		workItemId: "work",
		actor: { type: "user" as const, id: "fictional-owner" },
	};
	const accepted = await acceptWorkItem(db, {
		...base,
		acceptanceContract: { version: 1, doneLooksLike: "A summary is recorded" },
	});
	expect(accepted.metadata).toEqual({
		retained: true,
		laneDispatchReceiptId: expect.any(String),
		complexity: "moderate",
		routingRisk: "medium",
		labelReason: expect.any(String),
	});
	expect(accepted.dispatchState).toBe("ready");
	expect(accepted.description).toBe("Bounded brief");
	expect(sqlite.prepare("SELECT body FROM work_item_comments").all()).toEqual([
		{ body: expect.stringMatching(/^Dispatched to claude-code at /) },
	]);
	const changed = await updateWorkItemSpecification(db, {
		...base,
		executorReference: { type: "external_agent", id: "codex" },
		expectedWorkItemVersion: accepted.version,
	});
	expect(changed.dispatchState).toBe("ready");
	expect(changed.executorId).toBe("codex");
	expect(changed.executorType).toBe("external_agent");
	// The person's choice holds: the router and failover leave it alone.
	expect(changed.metadata?.onlyExecutor).toBe(true);
	// Handing it back to the routing rules lets them move it again.
	const routed = await updateWorkItemSpecification(db, {
		...base,
		executorReference: { type: "external_agent", id: "any-local" },
		expectedWorkItemVersion: changed.version,
	});
	expect(routed.metadata?.onlyExecutor).toBe(false);
	await expect(
		updateWorkItemSpecification(db, {
			...base,
			executorReference: { type: "external_agent", id: "claude-code" },
			expectedWorkItemVersion: accepted.version,
		}),
	).rejects.toThrow();
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM work_item_comments").get()?.n,
	).toBe(3);
	// Accept, two updates, and a `work.assigned` row for each executor change.
	expect(sqlite.prepare("SELECT count(*) AS n FROM work_events").get()?.n).toBe(
		5,
	);
	sqlite.close();
});

it("dispatches previously unassigned accepted Work to a human or tedi", async () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec("PRAGMA foreign_keys=OFF");
		sqlite.exec(
			schemaDdl(workItems, workEvents, workAttempts, workItemComments),
		);
		const db = createDbQueryClient(createD1Facade(sqlite));
		for (const executor of ["human", "tedi"] as const) {
			sqlite
				.prepare(
					"INSERT INTO work_items(id,org_id,title,disposition,created_at,metadata) VALUES(?,'org','T','accepted','2026-10-18T00:00:00.000Z','{}')",
				)
				.run(executor);
			const updated = await updateWorkItemSpecification(db, {
				orgId: "org",
				workItemId: executor,
				actor: { type: "user", id: "owner" },
				executorReference: { type: executor, id: executor },
			});
			expect(updated.dispatchState).toBe("ready");
			expect(updated.executorId).toBe(executor);
		}
	} finally {
		sqlite.close();
	}
});

it("a runner's hold stays until the Work is revised, and the revision makes it ready again", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(schemaDdl(workItems, workEvents, workAttempts, workItemComments));
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,metadata,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id,dispatch_state) VALUES('work','org-acme','Fictional guide','accepted','2026-10-18T00:00:00.000Z',?,'project','user','fictional-owner','external_agent','codex','ready')",
		)
		.run(JSON.stringify({}));
	const db = createDbQueryClient(createD1Facade(sqlite));
	const base = {
		orgId: "org-acme",
		workItemId: "work",
		actor: { type: "user" as const, id: "fictional-owner" },
	};
	const hold = {
		state: "held" as const,
		reason: "3 runs failed on this version of the task.",
		note: "exit 1",
	};
	const held = await updateWorkItemSpecification(db, {
		...base,
		laneDispatch: hold,
	});
	expect(held.dispatchState).toBe("held");
	expect(held.metadata?.laneDispatch).toEqual({
		reason: hold.reason,
		note: hold.note,
	});
	expect(held.version).toBe(2);
	// Recording the hold is bookkeeping: no dispatch receipt, same admission revision.
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM work_item_comments").get()?.n,
	).toBe(0);
	const proof = {
		workspaceId: "workspace",
		gadgetId: "gadget",
		revisionId: "app-revision",
		revision: 3,
	};
	const proofUpdate = {
		...base,
		expectedWorkItemVersion: held.version,
		runtimeAppProof: proof,
	};
	sqlite.exec(
		"INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at,runtime_state) VALUES('active','org-acme','work','external_agent','codex',1,'2026-11-19','2026-11-19','running')",
	);
	await expect(updateWorkItemSpecification(db, proofUpdate)).rejects.toThrow();
	sqlite.exec("DELETE FROM work_attempts WHERE id='active'");
	const configured = await updateWorkItemSpecification(db, proofUpdate);
	expect(configured).toMatchObject({
		dispatchState: "held",
		metadata: {
			laneDispatch: held.metadata?.laneDispatch,
			artifactKind: "runtime_app_revision",
			artifactRuntimeApp: proof,
		},
	});
	expect(configured.admissionSpecRevision).not.toBe(held.admissionSpecRevision);
	const revised = await updateWorkItemSpecification(db, {
		...base,
		description: "A repaired brief",
	});
	expect(revised.dispatchState).toBe("ready");
	expect(revised.admissionSpecRevision).not.toBe(held.admissionSpecRevision);
	expect(sqlite.prepare("SELECT body FROM work_item_comments").all()).toEqual([
		{ body: expect.stringMatching(/^Dispatched to codex at /) },
	]);
	// A coordinator's hold carries no reason and is left to the coordinator.
	await updateWorkItemSpecification(db, {
		...base,
		laneDispatch: { state: "held" },
	});
	const edited = await updateWorkItemSpecification(db, {
		...base,
		title: "Fictional guide, second edition",
	});
	expect(edited.dispatchState).toBe("held");
	sqlite.close();
});

it("keeps a coordinator's repository pin on the dispatch plan", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(schemaDdl(workItems, workEvents, workAttempts, workItemComments));
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,metadata,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id,dispatch_state) VALUES('work','org-acme','Fictional guide','accepted','2026-10-18T00:00:00.000Z',?,'project','user','fictional-owner','external_agent','codex','ready')",
		)
		.run(JSON.stringify({}));
	const db = createDbQueryClient(createD1Facade(sqlite));
	const base = {
		orgId: "org-acme",
		workItemId: "work",
		actor: { type: "user" as const, id: "fictional-owner" },
	};
	const pinned = await updateWorkItemSpecification(db, {
		...base,
		laneDispatch: { state: "ready", repository: "example/ops" },
	});
	expect(pinned.dispatchState).toBe("ready");
	expect(pinned.metadata?.laneDispatch).toEqual({
		repository: "example/ops",
	});
	// A plan without the pin clears it.
	const cleared = await updateWorkItemSpecification(db, {
		...base,
		laneDispatch: { state: "ready" },
	});
	expect(cleared.metadata?.laneDispatch).toBeNull();
	sqlite.close();
});

it("keeps the owner's exact executor+model pin through runner plan edits and fences admission on a pin change", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(schemaDdl(workItems, workEvents, workAttempts, workItemComments));
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,metadata,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id,dispatch_state) VALUES('work','org-acme','Fictional guide','accepted','2026-10-18T00:00:00.000Z',?,'project','user','fictional-owner','external_agent','any-local','ready')",
		)
		.run(JSON.stringify({}));
	const db = createDbQueryClient(createD1Facade(sqlite));
	const owner = {
		orgId: "org-acme",
		workItemId: "work",
		actor: { type: "user" as const, id: "fictional-owner" },
	};
	const runner = {
		...owner,
		actor: { type: "external_agent" as const, id: "codex" },
	};
	const pinned = await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "ready", executor: "devin", model: "swe-2" },
	});
	expect(pinned.metadata?.laneDispatch).toEqual({
		executor: "devin",
		model: "swe-2",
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
	// A runner's ready plan also preserves the pin.
	const resumed = await updateWorkItemSpecification(db, {
		...runner,
		laneDispatch: { state: "ready" },
	});
	expect(resumed.metadata?.laneDispatch).toEqual({
		executor: "devin",
		model: "swe-2",
	});
	expect(resumed.admissionSpecRevision).toBe(pinned.admissionSpecRevision);
	// The owner changing the pin is a real specification change: admission
	// fences on the new revision.
	const moved = await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "ready", executor: "devin", model: "swe-3" },
	});
	expect(moved.metadata?.laneDispatch).toEqual({
		executor: "devin",
		model: "swe-3",
	});
	expect(moved.admissionSpecRevision).not.toBe(pinned.admissionSpecRevision);
	// A plan without the pair clears it.
	const cleared = await updateWorkItemSpecification(db, {
		...owner,
		laneDispatch: { state: "ready" },
	});
	expect(cleared.metadata?.laneDispatch).toBeNull();
	expect(cleared.admissionSpecRevision).not.toBe(moved.admissionSpecRevision);
	sqlite.close();
});

it("acceptance renews a lapsed operational purpose window so the accepted item is admissible", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(schemaDdl(workItems, workEvents, workAttempts, workItemComments));
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,created_at,work_class,purpose_exception_expires_at,project_id,accountable_owner_type,accountable_owner_id) VALUES(?,?,?,?,?,?,'project','user','fictional-owner')",
		)
		.run(
			"work",
			"org-acme",
			"Fictional chore filed long ago",
			"2026-10-01T00:00:00.000Z",
			"maintenance",
			"2026-10-08T00:00:00.000Z",
		);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const acceptedAt = "2026-10-21T09:00:00.000Z";
	expect(
		hasActivePurposeContext(
			{
				workClass: "maintenance",
				objectiveId: null,
				purposeExceptionExpiresAt: "2026-10-08T00:00:00.000Z",
			},
			acceptedAt,
		),
	).toBe(false);
	const accepted = await acceptWorkItem(db, {
		orgId: "org-acme",
		workItemId: "work",
		actor: { type: "user", id: "fictional-owner" },
		acceptanceContract: { version: 1, doneLooksLike: "The chore is done" },
		acceptedAt,
	});
	expect(accepted.purposeExceptionExpiresAt).toBe("2026-10-28T09:00:00.000Z");
	expect(hasActivePurposeContext(accepted, acceptedAt)).toBe(true);
	sqlite.close();
});

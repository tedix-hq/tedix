import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { acceptWorkItem } from "./work-item-accept";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { hasActivePurposeContext } from "./purpose";

it("acceptance gives unassigned, unheld coding Work to any lane, and keeps held and assigned Work as they are", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO projects(id,org_id,key,name,metadata,created_at) VALUES('on','org','ON','Opted in',?,'2026-10-18'), ('off','org','OFF','Default','{}','2026-10-18')",
		)
		.run(JSON.stringify({ autoDispatchCoding: true }));
	const insert = sqlite.prepare(
		"INSERT INTO work_items(id,org_id,title,work_kind,project_id,dispatch_state,executor_type,executor_id,accountable_owner_type,accountable_owner_id,created_at,admission_spec_revision) VALUES(?,'org','Brief','coding',?,?,?,?, 'user','owner','2026-10-18T00:00:00.000Z','test')",
	);
	insert.run("auto", "on", null, null, null);
	insert.run("off", "off", null, null, null);
	insert.run("held", "on", "held", null, null);
	insert.run("assigned", "on", null, "human", "owner");
	const db = createDbQueryClient(createD1Facade(sqlite));
	const accept = (workItemId: string) =>
		acceptWorkItem(db, {
			orgId: "org",
			workItemId,
			actor: { type: "user", id: "owner" },
			acceptanceContract: { version: 1, doneLooksLike: "A result is recorded" },
			applyProjectDispatchDefault: true,
		});
	expect(await accept("auto")).toMatchObject({
		accountableOwnerId: "owner",
		executorType: "external_agent",
		executorId: "any-local",
		dispatchState: "ready",
	});
	expect(await accept("off")).toMatchObject({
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
	).toEqual([
		{ work_item_id: "assigned" },
		{ work_item_id: "auto" },
		{ work_item_id: "off" },
	]);
});

it("acceptance and reassignment atomically preserve the brief, ready dispatch, and leave one receipt per successful change", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,description,created_at,metadata,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id,admission_spec_revision) VALUES(?,?,?,?,?,?,'project','user','fictional-owner','external_agent','claude-code','test')",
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
		complexity: "general",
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
});

it("dispatches previously unassigned accepted Work to a human or tedi", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbQueryClient(createD1Facade(sqlite));
	for (const executor of ["human", "tedi"] as const) {
		sqlite
			.prepare(
				"INSERT INTO work_items(id,org_id,title,disposition,created_at,metadata,admission_spec_revision) VALUES(?,'org','T','accepted','2026-10-18T00:00:00.000Z','{}','test')",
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
});

it("a runner's hold stays until the Work is revised, and the revision makes it ready again", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,metadata,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id,dispatch_state,admission_spec_revision) VALUES('work','org-acme','Fictional guide','accepted','2026-10-18T00:00:00.000Z',?,'project','user','fictional-owner','external_agent','codex','ready','test')",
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
	// Seed a running Attempt directly; admission is outside this suite.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	sqlite.exec(
		"INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,runtime_state) VALUES('active','org-acme','work','external_agent','codex','session','codex:session',1,'2026-11-19','2026-11-19','running')",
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
});

it("keeps a coordinator's repository pin on the dispatch plan", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,metadata,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id,dispatch_state,admission_spec_revision) VALUES('work','org-acme','Fictional guide','accepted','2026-10-18T00:00:00.000Z',?,'project','user','fictional-owner','external_agent','codex','ready','test')",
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
});

it("keeps the owner's exact executor+model pin through runner plan edits and fences admission on a pin change", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,metadata,project_id,accountable_owner_type,accountable_owner_id,executor_type,executor_id,dispatch_state,admission_spec_revision) VALUES('work','org-acme','Fictional guide','accepted','2026-10-18T00:00:00.000Z',?,'project','user','fictional-owner','external_agent','any-local','ready','test')",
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
});

it("acceptance renews a lapsed operational purpose window so the accepted item is admissible", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,created_at,work_class,purpose_exception_expires_at,project_id,accountable_owner_type,accountable_owner_id,admission_spec_revision) VALUES(?,?,?,?,?,?,'project','user','fictional-owner','test')",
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
});

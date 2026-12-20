import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	createMigratedPostgres,
	createPostgresSessionStore,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { detachWorkItemFromCase, linkWorkItemToCase } from "./case-items";
import { createWorkCase } from "./case-lifecycle";
import {
	restoreWorkItemFiling,
	updateWorkItemSpecification,
} from "@tedix/db/queries/work-items/work-item-specification";

const NOW = "2026-11-16T12:00:00.000Z";
const actor = { type: "user" as const, id: "owner" };

async function setup() {
	const { db, engine, url, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org');
		INSERT INTO tedis (id,organization_id,name,slug) VALUES ('t','org','Worker','worker');
		INSERT INTO tedi_objectives (id,org_id,tedi_id,title,accountable_owner_type,accountable_owner_id,created_at)
		VALUES ('o1','org','t','Goal','tedi','t','${NOW}');
		INSERT INTO projects (id,org_id,key,name,objective_id,created_at) VALUES ('p1','org','P','Project','o1','${NOW}');
	`);
	const insert = (...params: unknown[]) =>
		engine.query(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,project_id,work_class,objective_id,purpose_exception_expires_at,admission_spec_revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'test')",
			params,
		);
	// Original filings: no project and a maintenance exception; and an objective one.
	await insert(
		"free",
		"org",
		"Free",
		"accepted",
		NOW,
		null,
		"maintenance",
		null,
		"2026-11-30T00:00:00.000Z",
	);
	await insert(
		"obj",
		"org",
		"Obj",
		"accepted",
		NOW,
		"p1",
		"objective",
		"o1",
		null,
	);
	await insert(
		"done",
		"org",
		"Done",
		"completed",
		NOW,
		null,
		"hygiene",
		null,
		"2026-11-30T00:00:00.000Z",
	);
	return { db, engine, url };
}

async function row(engine: PostgresTestEngine, id: string) {
	const {
		rows: [found],
	} = await engine.query<{
		version: number;
		admission_spec_revision: string;
	}>(
		"SELECT project_id,objective_id,work_class,purpose_exception_expires_at,version::int,admission_spec_revision FROM work_items WHERE id=$1",
		[id],
	);
	return found!;
}

it("restores the exact original filing, nulls included, and audits both sides", async () => {
	const { engine, db } = await setup();
	const original = await row(engine, "free");
	// The cleanup: file into a project as objective Work.
	const filed = await updateWorkItemSpecification(db, {
		orgId: "org",
		workItemId: "free",
		actor,
		projectId: "p1",
		objectiveId: "o1",
		workClass: "objective",
		purposeExceptionExpiresAt: null,
	});
	expect(filed.workClass).toBe("objective");

	const restored = await restoreWorkItemFiling(db, {
		orgId: "org",
		workItemId: "free",
		actor,
		expectedWorkItemVersion: filed.version,
		filing: {
			projectId: null,
			objectiveId: null,
			workClass: "maintenance",
			purposeExceptionExpiresAt: "2026-11-30T00:00:00.000Z",
		},
	});
	expect(restored).toMatchObject({
		projectId: null,
		objectiveId: null,
		workClass: "maintenance",
		purposeExceptionExpiresAt: "2026-11-30T00:00:00.000Z",
		disposition: "accepted",
	});
	const after = await row(engine, "free");
	expect({ ...after, version: 0, admission_spec_revision: 0 }).toEqual({
		...original,
		version: 0,
		admission_spec_revision: 0,
	});
	expect(after.admission_spec_revision).not.toBe(
		original.admission_spec_revision,
	);
	const event = (
		await engine.query(
			"SELECT payload,actor_id FROM work_events WHERE work_item_id='free' AND event_type='work.filing_restored'",
		)
	).rows[0];
	expect(event?.actor_id).toBe("owner");
	expect(event?.payload).toMatchObject({
		from: { projectId: "p1", objectiveId: "o1", workClass: "objective" },
		to: { projectId: null, objectiveId: null, workClass: "maintenance" },
	});
	// Earlier history is still there.
	expect(
		(
			await engine.query(
				"SELECT COUNT(*)::int AS n FROM work_events WHERE work_item_id='free'",
			)
		).rows[0],
	).toEqual({ n: 2 });
});

it("refuses a stale version, closed Work, and Work with a live Attempt", async () => {
	const { engine, db } = await setup();
	const filing = {
		projectId: null,
		objectiveId: null,
		workClass: null,
		purposeExceptionExpiresAt: null,
	};
	const base = { orgId: "org", actor, filing } as const;
	await expect(
		restoreWorkItemFiling(db, {
			...base,
			workItemId: "obj",
			expectedWorkItemVersion: 99,
		}),
	).rejects.toThrow(/expected version/);
	await expect(
		restoreWorkItemFiling(db, {
			...base,
			workItemId: "done",
			expectedWorkItemVersion: (await row(engine, "done")).version,
		}),
	).rejects.toThrow(/NOT_READY/);
	await engine.exec(`
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('admission','org','obj',1,'test','tedi','t','admitted','${NOW}','2099-01-01','${NOW}');
		INSERT INTO work_attempts
			(id,admission_id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
		VALUES ('a1','admission','org','obj','tedi','t','running',1,'${NOW}','${NOW}','2099-01-01');
	`);
	await expect(
		restoreWorkItemFiling(db, {
			...base,
			workItemId: "obj",
			expectedWorkItemVersion: (await row(engine, "obj")).version,
			updatedAt: NOW,
		}),
	).rejects.toThrow(/live Attempt/);
	expect(await row(engine, "obj")).toMatchObject({
		project_id: "p1",
		work_class: "objective",
	});
});

it("detaches an epic link without touching the Work, and it can be re-attached", async () => {
	const { engine, db } = await setup();
	await createWorkCase(db, {
		id: "epic",
		orgId: "org",
		title: "Epic",
		kind: "other",
		accountableOwnerType: "system",
		accountableOwnerId: "tedix",
		openedAt: NOW,
		now: NOW,
	});
	await linkWorkItemToCase(db, {
		id: "link-1",
		orgId: "org",
		caseId: "epic",
		workItemId: "free",
		rationale: "why",
		discoveredAt: NOW,
	});
	const detached = await detachWorkItemFromCase(db, {
		orgId: "org",
		caseId: "epic",
		workItemId: "free",
		actor,
		now: NOW,
	});
	expect(detached).toMatchObject({ id: "link-1", rationale: "why" });
	expect(
		(await engine.query("SELECT COUNT(*)::int AS n FROM work_case_items"))
			.rows[0],
	).toEqual({ n: 0 });
	expect(
		(await engine.query("SELECT COUNT(*)::int AS n FROM work_items")).rows[0],
	).toEqual({
		n: 3,
	});
	const events = (
		await engine.query(
			"SELECT payload FROM work_events WHERE event_type='work.case_detached'",
		)
	).rows;
	expect(events).toHaveLength(1);
	const event = events[0]!;
	expect(event?.payload).toMatchObject({
		caseId: "epic",
		rationale: "why",
		discoveredAt: NOW,
	});
	await expect(
		detachWorkItemFromCase(db, {
			orgId: "org",
			caseId: "epic",
			workItemId: "free",
			actor,
			now: NOW,
		}),
	).rejects.toThrow(/not attached/);
	await linkWorkItemToCase(db, {
		id: "link-2",
		orgId: "org",
		caseId: "epic",
		workItemId: "free",
		rationale: detached.rationale,
		discoveredAt: detached.discoveredAt,
	});
	expect(
		(await engine.query("SELECT COUNT(*)::int AS n FROM work_case_items"))
			.rows[0],
	).toEqual({ n: 1 });
});

it("keeps the epic link and writes no event when the Work Item version moves during detach", async () => {
	const { engine, db, url } = await setup();
	await createWorkCase(db, {
		id: "epic",
		orgId: "org",
		title: "Epic",
		kind: "other",
		accountableOwnerType: "system",
		accountableOwnerId: "tedix",
		openedAt: NOW,
		now: NOW,
	});
	await linkWorkItemToCase(db, {
		id: "link-1",
		orgId: "org",
		caseId: "epic",
		workItemId: "free",
		rationale: "why",
		discoveredAt: NOW,
	});
	const peer = await createPostgresSessionStore(url);
	const realBatch = db.batch.bind(db);
	vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
		await peer.engine.exec(
			"UPDATE work_items SET version=version+1 WHERE id='free'",
		);
		return realBatch(statements);
	});
	try {
		await expect(
			detachWorkItemFromCase(db, {
				orgId: "org",
				caseId: "epic",
				workItemId: "free",
				actor,
				now: NOW,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	} finally {
		await peer.close();
	}
	expect(
		(await engine.query("SELECT COUNT(*)::int AS n FROM work_case_items"))
			.rows[0],
	).toEqual({ n: 1 });
	expect(
		(
			await engine.query(
				"SELECT COUNT(*)::int AS n FROM work_events WHERE event_type='work.case_detached'",
			)
		).rows[0],
	).toEqual({ n: 0 });
});

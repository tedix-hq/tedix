import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import { expect, it } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import {
	setParentProcedure,
	removeRelationProcedure,
	addRelationProcedure,
} from "./coordination-git";

const id = "11111111-1111-4111-8111-111111111111";
const parent = "22222222-2222-4222-8222-222222222222";
const foreign = "33333333-3333-4333-8333-333333333333";
async function fixture() {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, "org", "other");
	await core.engine.exec(
		"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('member','org','subject','user','member@example.test','owner','active')",
	);
	for (const [itemId, orgId] of [
		[id, "org"],
		[parent, "org"],
		[foreign, "other"],
	]) {
		await core.engine.query(
			"INSERT INTO work_items(id,org_id,title,created_at,disposition,version,admission_spec_revision) VALUES($1,$2,'Task','2026-11-26','accepted',1,'test')",
			[itemId!, orgId!],
		);
	}
	const context = {
		db: core.db,
		organizationId: "org",
		authType: "user",
		user: { sub: "subject" },
		headers: new Headers(),
	} as BaseContext;
	const setParent = (
		parentWorkItemId: string | null,
		expectedWorkItemVersion?: number,
	) =>
		setParentProcedure["~orpc"].handler!({
			input: { id, parentWorkItemId, expectedWorkItemVersion },
			context,
			path: [],
			procedure: setParentProcedure,
			signal: undefined,
			lastEventId: undefined,
		});
	const remove = (relatedWorkItemId: string) =>
		removeRelationProcedure["~orpc"].handler!({
			input: { workItemId: id, relatedWorkItemId, kind: "blocks" },
			context,
			path: [],
			procedure: removeRelationProcedure,
			signal: undefined,
			lastEventId: undefined,
		});
	const add = () =>
		addRelationProcedure["~orpc"].handler!({
			input: { id, toWorkItemId: parent, relationType: "blocks" },
			context,
			path: [],
			procedure: addRelationProcedure,
			signal: undefined,
			lastEventId: undefined,
		});
	return { core, setParent, remove, add };
}

it("refuses cyclic, cross-org and cancelled parents without changing Work; steward edits retain CAS and an event", async () => {
	const { core, setParent } = await fixture();
	await core.engine.query(
		"UPDATE work_items SET parent_work_item_id=$1 WHERE id=$2",
		[id, parent],
	);
	await expect(setParent(parent)).rejects.toMatchObject({
		code: "BAD_REQUEST",
	});
	await expect(setParent(foreign)).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
	await core.engine.query(
		"UPDATE work_items SET parent_work_item_id=NULL, disposition='cancelled' WHERE id=$1",
		[parent],
	);
	await expect(setParent(parent)).rejects.toMatchObject({
		code: "CONFLICT",
		message: expect.stringContaining("Parent Work Item is cancelled"),
	});
	expect(
		(await core.engine.query("SELECT count(*) AS n FROM work_events")).rows[0]
			?.n,
	).toBe(0);
	await core.engine.query(
		"UPDATE work_items SET disposition='accepted' WHERE id=$1",
		[parent],
	);
	await core.engine.exec("UPDATE organization_members SET role='member'");
	await expect(setParent(parent)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await core.engine.query(
		"UPDATE work_items SET steward_type='user', steward_id='user' WHERE id=$1",
		[id],
	);
	expect(await setParent(parent, 1)).toMatchObject({
		parentWorkItemId: parent,
		version: 2,
	});
	await expect(setParent(null, 1)).rejects.toMatchObject({
		code: "CONFLICT",
	});
	expect(await setParent(null, 2)).toMatchObject({
		parentWorkItemId: null,
		version: 3,
	});
	expect(
		(
			await core.engine.query(
				"SELECT count(*) AS n FROM work_events WHERE event_type='work.parent_changed'",
			)
		).rows[0]?.n,
	).toBe(2);
});

it("refuses cross-org relation removal and unrelated members; either endpoint steward can remove with one event", async () => {
	const { core, remove } = await fixture();
	await core.engine.query(
		"INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES('relation','org',$1,$2,'blocks','2026-11-26')",
		[id, parent],
	);
	await expect(remove(foreign)).rejects.toMatchObject({ code: "NOT_FOUND" });
	await core.engine.exec("UPDATE organization_members SET role='member'");
	await expect(remove(parent)).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(
		(await core.engine.query("SELECT count(*) AS n FROM work_events")).rows[0]
			?.n,
	).toBe(0);
	await core.engine.query(
		"UPDATE work_items SET steward_type='user', steward_id='user' WHERE id=$1",
		[parent],
	);
	expect(await remove(parent)).toEqual({ removed: true });
	expect(await remove(parent)).toEqual({ removed: false });
	expect(
		(await core.engine.query("SELECT count(*) AS n FROM work_item_relations"))
			.rows[0]?.n,
	).toBe(0);
	expect(
		(await core.engine.query("SELECT event_type, actor_id FROM work_events"))
			.rows,
	).toEqual([{ event_type: "work.relation_removed", actor_id: "user" }]);
});

it("refuses relation adds by members who steward neither Work Item", async () => {
	const { core, add } = await fixture();
	await core.engine.exec("UPDATE organization_members SET role='member'");
	await expect(add()).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(
		(await core.engine.query("SELECT count(*) AS n FROM work_item_relations"))
			.rows[0]?.n,
	).toBe(0);
});

it.each([id, parent])(
	"lets the steward of %s add the relation",
	async (itemId) => {
		const { core, add } = await fixture();
		await core.engine.exec("UPDATE organization_members SET role='member'");
		await core.engine.query(
			"UPDATE work_items SET steward_type='user', steward_id='user' WHERE id=$1",
			[itemId],
		);
		await expect(add()).resolves.toMatchObject({
			fromWorkItemId: id,
			toWorkItemId: parent,
		});
	},
);

it("lets an admin who stewards neither Work Item add the relation", async () => {
	const { core, add } = await fixture();
	await core.engine.exec("UPDATE organization_members SET role='admin'");
	await expect(add()).resolves.toMatchObject({
		fromWorkItemId: id,
		toWorkItemId: parent,
	});
});

it("records one relation_added event with the actor; a repeated add records none", async () => {
	const { core, add } = await fixture();
	await add();
	await add();
	expect(
		(
			await core.engine.query(
				"SELECT work_item_id, event_type, actor_id, payload FROM work_events",
			)
		).rows,
	).toEqual([
		{
			work_item_id: id,
			event_type: "work.relation_added",
			actor_id: "user",
			payload: { toWorkItemId: parent, kind: "blocks" },
		},
	]);
	expect(
		(await core.engine.query("SELECT count(*) AS n FROM work_item_relations"))
			.rows[0]?.n,
	).toBe(1);
});

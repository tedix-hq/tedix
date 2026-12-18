import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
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
function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(
		"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('member','org','subject','user','member@example.test','owner','active')",
	);
	for (const [itemId, orgId] of [
		[id, "org"],
		[parent, "org"],
		[foreign, "other"],
	]) {
		sqlite
			.prepare(
				"INSERT INTO work_items(id,org_id,title,created_at,disposition,version,admission_spec_revision) VALUES(?,?,'Task','2026-11-26','accepted',1,'test')",
			)
			.run(itemId!, orgId!);
	}
	const context = {
		db: createDbClient(createD1Facade(sqlite)),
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
	return { sqlite, setParent, remove, add };
}

it("refuses cyclic, cross-org and cancelled parents without changing Work; steward edits retain CAS and an event", async () => {
	const { sqlite, setParent } = fixture();
	sqlite
		.prepare("UPDATE work_items SET parent_work_item_id=? WHERE id=?")
		.run(id, parent);
	await expect(setParent(parent)).rejects.toMatchObject({
		code: "BAD_REQUEST",
	});
	await expect(setParent(foreign)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	sqlite
		.prepare(
			"UPDATE work_items SET parent_work_item_id=NULL, disposition='cancelled' WHERE id=?",
		)
		.run(parent);
	await expect(setParent(parent)).rejects.toMatchObject({
		code: "CONFLICT",
		message: expect.stringContaining("Parent Work Item is cancelled"),
	});
	expect(sqlite.prepare("SELECT count(*) AS n FROM work_events").get()?.n).toBe(
		0,
	);
	sqlite
		.prepare("UPDATE work_items SET disposition='accepted' WHERE id=?")
		.run(parent);
	sqlite.exec("UPDATE organization_members SET role='member'");
	await expect(setParent(parent)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	sqlite
		.prepare(
			"UPDATE work_items SET steward_type='user', steward_id='user' WHERE id=?",
		)
		.run(id);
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
		sqlite
			.prepare(
				"SELECT count(*) AS n FROM work_events WHERE event_type='work.parent_changed'",
			)
			.get()?.n,
	).toBe(2);
});

it("refuses cross-org relation removal and unrelated members; either endpoint steward can remove with one event", async () => {
	const { sqlite, remove } = fixture();
	sqlite
		.prepare(
			"INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES('relation','org',?,?,'blocks','2026-11-26')",
		)
		.run(id, parent);
	await expect(remove(foreign)).rejects.toMatchObject({ code: "FORBIDDEN" });
	sqlite.exec("UPDATE organization_members SET role='member'");
	await expect(remove(parent)).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(sqlite.prepare("SELECT count(*) AS n FROM work_events").get()?.n).toBe(
		0,
	);
	sqlite
		.prepare(
			"UPDATE work_items SET steward_type='user', steward_id='user' WHERE id=?",
		)
		.run(parent);
	expect(await remove(parent)).toEqual({ removed: true });
	expect(await remove(parent)).toEqual({ removed: false });
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM work_item_relations").get()?.n,
	).toBe(0);
	expect(
		sqlite.prepare("SELECT event_type, actor_id FROM work_events").all(),
	).toEqual([{ event_type: "work.relation_removed", actor_id: "user" }]);
});

it("refuses relation adds by members who steward neither Work Item", async () => {
	const { sqlite, add } = fixture();
	sqlite.exec("UPDATE organization_members SET role='member'");
	await expect(add()).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM work_item_relations").get()?.n,
	).toBe(0);
});

it.each([id, parent])(
	"lets the steward of %s add the relation",
	async (itemId) => {
		const { sqlite, add } = fixture();
		sqlite.exec("UPDATE organization_members SET role='member'");
		sqlite
			.prepare(
				"UPDATE work_items SET steward_type='user', steward_id='user' WHERE id=?",
			)
			.run(itemId);
		await expect(add()).resolves.toMatchObject({
			fromWorkItemId: id,
			toWorkItemId: parent,
		});
	},
);

it("lets an admin who stewards neither Work Item add the relation", async () => {
	const { sqlite, add } = fixture();
	sqlite.exec("UPDATE organization_members SET role='admin'");
	await expect(add()).resolves.toMatchObject({
		fromWorkItemId: id,
		toWorkItemId: parent,
	});
});

it("records one relation_added event with the actor; a repeated add records none", async () => {
	const { sqlite, add } = fixture();
	await add();
	await add();
	expect(
		sqlite
			.prepare(
				"SELECT work_item_id, event_type, actor_id, payload FROM work_events",
			)
			.all(),
	).toEqual([
		{
			work_item_id: id,
			event_type: "work.relation_added",
			actor_id: "user",
			payload: JSON.stringify({ toWorkItemId: parent, kind: "blocks" }),
		},
	]);
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM work_item_relations").get()?.n,
	).toBe(1);
});

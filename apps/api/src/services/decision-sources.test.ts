import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { expect, it } from "vite-plus/test";
import { decisionSourcesCurrent } from "@tedix/db/queries/work-items/decision-sources";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";

const orgId = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const revisionId = "00000000-0000-4000-8000-000000000003";
const at = "2026-10-21T17:16:00.000Z";

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbClient(createD1Facade(sqlite));
	const check = (sources: unknown, subject = "Delete the paused copy?") =>
		decisionSourcesCurrent(db, orgId, {
			creatorType: "external_agent",
			creatorId: "asking-agent",
			createdAt: at,
			status: "open",
			targetType: "user",
			subject,
			prompt: "Review the current facts.",
			metadata: sources === undefined ? {} : { decisionSources: sources },
		});
	return { sqlite, check };
}

it("checks every source and rejects missing or cross-organization Work", async () => {
	const { sqlite, check } = fixture();
	const source = { kind: "work", id, version: 1, commentCount: 0 };
	expect(await check([source])).toBe(false);
	sqlite
		.prepare(
			"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,?,?,'revision-1')",
		)
		.run(id, "other-org", "Private task", at);
	expect(await check([source])).toBe(false);
	sqlite.prepare("UPDATE work_items SET org_id=? WHERE id=?").run(orgId, id);
	expect(await check([source, { kind: "output", id, revisionId }])).toBe(false);
});

it("withholds revised, archived and cross-organization outputs", async () => {
	const { sqlite, check } = fixture();
	sqlite
		.prepare(
			"INSERT INTO workspace_output_index (id,output_id,organization_id,workspace_id,revision,is_current,status,output_kind,title,revision_id,output_created_by_kind,output_created_by_id,revision_created_by_kind,revision_created_by_id,output_created_at,revision_created_at,updated_at) VALUES (?,?,?,'workspace',1,1,'active','document','Resource state',?,'user','owner','user','owner',?,?,?)",
		)
		.run(id, id, orgId, revisionId, at, at, at);
	const sources = [{ kind: "output", id, revisionId }];
	expect(await check(sources)).toBe(true);
	sqlite
		.prepare("UPDATE workspace_output_index SET revision_id=? WHERE id=?")
		.run(id, id);
	expect(await check(sources)).toBe(false);
	sqlite
		.prepare(
			"UPDATE workspace_output_index SET revision_id=?,status='archived' WHERE id=?",
		)
		.run(revisionId, id);
	expect(await check(sources)).toBe(false);
	sqlite
		.prepare(
			"UPDATE workspace_output_index SET status='active',organization_id='other-org' WHERE id=?",
		)
		.run(id);
	expect(await check(sources)).toBe(false);
});

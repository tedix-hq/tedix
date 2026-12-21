import { expect, it } from "vite-plus/test";
import { decisionSourcesCurrent } from "@tedix/db/queries/work-items/decision-sources";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";

const orgId = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const revisionId = "00000000-0000-4000-8000-000000000003";
const at = "2026-10-21T17:16:00.000Z";

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, orgId, "other-org");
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
	return { engine, check };
}

it("checks every source and rejects missing or cross-organization Work", async () => {
	const { engine, check } = await fixture();
	const source = { kind: "work", id, version: 1, commentCount: 0 };
	expect(await check([source])).toBe(false);
	await engine.query(
		"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ($1,'other-org','Private task',$2,'revision-1')",
		[id, at],
	);
	expect(await check([source])).toBe(false);
	await engine.query("UPDATE work_items SET org_id=$1 WHERE id=$2", [
		orgId,
		id,
	]);
	expect(await check([source, { kind: "output", id, revisionId }])).toBe(false);
});

it("withholds revised, archived and cross-organization outputs", async () => {
	const { engine, check } = await fixture();
	await engine.query(
		"INSERT INTO workspace_output_index (id,output_id,organization_id,workspace_id,revision,is_current,status,output_kind,title,revision_id,output_created_by_kind,output_created_by_id,revision_created_by_kind,revision_created_by_id,output_created_at,revision_created_at,updated_at) VALUES ($1,$1,$2,'workspace',1,1,'active','document','Resource state',$3,'user','owner','user','owner',$4,$4,$4)",
		[id, orgId, revisionId, at],
	);
	const sources = [{ kind: "output", id, revisionId }];
	expect(await check(sources)).toBe(true);
	await engine.query(
		"UPDATE workspace_output_index SET revision_id=$1 WHERE id=$1",
		[id],
	);
	expect(await check(sources)).toBe(false);
	await engine.query(
		"UPDATE workspace_output_index SET revision_id=$1,status='archived' WHERE id=$2",
		[revisionId, id],
	);
	expect(await check(sources)).toBe(false);
	await engine.query(
		"UPDATE workspace_output_index SET status='active',organization_id='other-org' WHERE id=$1",
		[id],
	);
	expect(await check(sources)).toBe(false);
});

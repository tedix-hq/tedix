import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createPGliteFacade } from "../../test/pglite-facade";

const createdAt = "2026-11-01T00:00:00.000Z";

// Parity proof for the two D1 work_interaction_delegation_guard carve-outs that
// were ported to Postgres in
// drizzle-pg/20261128170000_work_interaction_delegation_guard_carveouts:
// commitment reminder annotation on open questions and the one-time delegated
// approval undo stamp on resolved delegated interactions. Triggers stay
// enabled; every write goes through the deployed guard chain.
describe("work_interaction_delegation_guard on postgres", () => {
	let engine: PGlite;
	let close: () => unknown;
	beforeAll(async () => {
		const fixture = await createPGliteFacade();
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../../drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		engine = fixture.engine;
		close = fixture.close;
		await engine.exec(`
			INSERT INTO organizations(id,name,slug,metadata)
			VALUES('org','Org','org','{}');
			INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,kind,role,status)
			VALUES('m-person','org','person','descope-person','person@example.test','human','member','active');
			INSERT INTO tedis(id,organization_id,owner_user_id,name,slug,status,retired_at)
			VALUES('builder','org','person','Builder','builder','active',NULL);
			INSERT INTO work_interactions(id,org_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES
				('q-commit','org','question','open','Pick a date','Choose Friday or Monday','system','tedix','user','person','${createdAt}','{"note":"keep"}'),
				('q-neg','org','question','open','Pick a date','Choose Friday or Monday','system','tedix','user','person','${createdAt}','{"note":"keep"}'),
				('q-resolved','org','question','open','Pick a date','Choose Friday or Monday','system','tedix','user','person','${createdAt}','{"delegatedApproval":{"ownerId":"person","actorType":"tedi","actorId":"builder"}}'),
				('q-resolved2','org','question','open','Pick a date','Choose Friday or Monday','system','tedix','user','person','${createdAt}','{"delegatedApproval":{"ownerId":"person","actorType":"tedi","actorId":"builder"}}'),
				('q-delegate','org','question','open','Pick a date','Choose Friday or Monday','system','tedix','user','person','${createdAt}','{}'),
				('q-nodelegate','org','question','open','Pick a date','Choose Friday or Monday','system','tedix','user','person','${createdAt}','{}');
		`);
	});
	afterAll(() => close());

	const metadata = async (id: string) =>
		(
			await engine.query<{ metadata: Record<string, unknown> }>(
				`SELECT metadata FROM work_interactions WHERE id = $1`,
				[id],
			)
		).rows[0]?.metadata;

	it("stamps the resolving response so the undo carve-out has a resolved delegated row", async () => {
		await engine.exec(`
			INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at)
			VALUES
				('resp-1','org','q-resolved',2,'fence-1','user','person','Ship it','answer',true,'{}','2026-11-02T00:00:00.000Z'),
				('resp-2','org','q-resolved2',2,'fence-2','user','person','Ship it','answer',true,'{}','2026-11-02T00:00:00.000Z');
		`);
		const row = await engine.query<{ status: string; version: string }>(
			`SELECT status, version::text AS version FROM work_interactions WHERE id IN ('q-resolved','q-resolved2') ORDER BY id`,
		);
		expect(row.rows).toEqual([
			{ status: "resolved", version: "2" },
			{ status: "resolved", version: "2" },
		]);
	});

	it("allows the commitment reminder annotation on an open question", async () => {
		await engine.exec(`
			UPDATE work_interactions SET version=version+1,
				metadata = metadata || '{"commitmentKey":"interaction:q-commit","dedupeKey":"interaction:q-commit:2026-11-28","decisionClass":"personal.proposal.commitment"}'::jsonb
			WHERE id='q-commit';
		`);
		expect(await metadata("q-commit")).toMatchObject({
			note: "keep",
			commitmentKey: "interaction:q-commit",
			dedupeKey: "interaction:q-commit:2026-11-28",
			decisionClass: "personal.proposal.commitment",
		});
	});

	it.each([
		[
			"an unrelated metadata key",
			`version=version+1, metadata = metadata || '{"surprise":"x"}'::jsonb`,
		],
		[
			"a wrong commitmentKey",
			`version=version+1, metadata = metadata || '{"commitmentKey":"interaction:other","dedupeKey":"interaction:other:2026-11-28","decisionClass":"personal.proposal.commitment"}'::jsonb`,
		],
		[
			"a dedupeKey suffix that is not a real date",
			`version=version+1, metadata = metadata || '{"commitmentKey":"interaction:q-neg","dedupeKey":"interaction:q-neg:2026-13-99","decisionClass":"personal.proposal.commitment"}'::jsonb`,
		],
		[
			"annotation without the version bump",
			`metadata = metadata || '{"commitmentKey":"interaction:q-neg","dedupeKey":"interaction:q-neg:2026-11-28","decisionClass":"personal.proposal.commitment"}'::jsonb`,
		],
		[
			"an annotation on a non-question kind",
			`kind='input', version=version+1, metadata = metadata || '{"commitmentKey":"interaction:q-neg","dedupeKey":"interaction:q-neg:2026-11-28","decisionClass":"personal.proposal.commitment"}'::jsonb`,
		],
	])("rejects commitment annotation with %s", async (_name, set) => {
		await expect(
			engine.exec(`UPDATE work_interactions SET ${set} WHERE id='q-neg';`),
		).rejects.toThrow(/invalid interaction delegation/);
	});

	it("rejects an unrelated metadata write on an open question", async () => {
		await expect(
			engine.exec(`
				UPDATE work_interactions SET version=version+1,
					metadata = metadata || '{"unrelated":true}'::jsonb
				WHERE id='q-neg';
			`),
		).rejects.toThrow(/invalid interaction delegation/);
	});

	it("allows stamping the delegated approval undo markers once on a resolved delegated interaction", async () => {
		await engine.exec(`
			UPDATE work_interactions SET
				metadata = metadata || '{"delegatedApprovalUndoneAt":"2026-11-03T00:00:00.000Z","delegatedApprovalUndoId":"undo-1"}'::jsonb
			WHERE id='q-resolved';
		`);
		expect(await metadata("q-resolved")).toMatchObject({
			delegatedApproval: { ownerId: "person", actorId: "builder" },
			delegatedApprovalUndoneAt: "2026-11-03T00:00:00.000Z",
			delegatedApprovalUndoId: "undo-1",
		});
	});

	it("rejects a second undo stamp and an undo stamp bundled with other metadata", async () => {
		await expect(
			engine.exec(`
				UPDATE work_interactions SET
					metadata = metadata || '{"delegatedApprovalUndoneAt":"2026-11-04T00:00:00.000Z","delegatedApprovalUndoId":"undo-2"}'::jsonb
				WHERE id='q-resolved';
			`),
		).rejects.toThrow(/invalid interaction delegation/);
		await expect(
			engine.exec(`
				UPDATE work_interactions SET
					metadata = metadata || '{"delegatedApprovalUndoneAt":"2026-11-03T00:00:00.000Z","delegatedApprovalUndoId":"undo-x","extra":"x"}'::jsonb
				WHERE id='q-resolved2';
			`),
		).rejects.toThrow(/invalid interaction delegation/);
	});

	it("rejects undo markers on an open interaction", async () => {
		await expect(
			engine.exec(`
				UPDATE work_interactions SET
					metadata = metadata || '{"delegatedApprovalUndoneAt":"2026-11-03T00:00:00.000Z","delegatedApprovalUndoId":"undo-1"}'::jsonb
				WHERE id='q-commit';
			`),
		).rejects.toThrow(/invalid interaction delegation/);
	});

	it("still allows a valid delegation to a tedi and rejects an unsigned retarget", async () => {
		await engine.exec(`
			UPDATE work_interactions SET target_type='tedi', target_id='builder', version=version+1,
				metadata = metadata || '{"delegation":{"fromType":"user","fromId":"person","toTediId":"builder","delegatedAt":"2026-11-02T00:00:00.000Z"}}'::jsonb
			WHERE id='q-delegate';
		`);
		const row = await engine.query<{ target_type: string; target_id: string }>(
			`SELECT target_type, target_id FROM work_interactions WHERE id='q-delegate'`,
		);
		expect(row.rows[0]).toEqual({ target_type: "tedi", target_id: "builder" });
		await expect(
			engine.exec(`
				UPDATE work_interactions SET target_type='tedi', target_id='builder', version=version+1
				WHERE id='q-nodelegate';
			`),
		).rejects.toThrow(/invalid interaction delegation/);
	});
});

import { expect, it, vi } from "vite-plus/test";
import { withCoreStore } from "@tedix/db/core-store/scope";
import * as members from "@tedix/db/queries/member-reads";
import * as projects from "@tedix/db/queries/projects/crud";
import { listWorkItemEvents } from "@tedix/db/queries/work-items/events";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { migratedCoreFixture } from "../../test/core-postgres";
import { runWorkProposalTriage } from "./work-proposal-triage";

const { judge } = vi.hoisted(() => ({ judge: vi.fn() }));
vi.mock("../services/work-proposal-judgment", () => ({
	judgeWorkProposal: judge,
}));

it("accepts routine Work, links duplicates, holds risky or malformed proposals and skips disabled organizations", async () => {
	const { db, engine, url } = await migratedCoreFixture();
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	const run = (time: number) =>
		withCoreStore(env, () => runWorkProposalTriage(env, time));
	const at = "2026-12-01T10:00:00.000Z";
	const tick = Date.parse(at);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug, metadata) VALUES
			('org', 'Example', 'example', '{"workProposalTriage":{"digestMinutes":2}}'),
			('off', 'Disabled', 'disabled', '{"workProposalTriage":{"enabled":false}}');
		INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,role,status)
			VALUES ('member','org','person','person-sub','person@example.test','owner','active'),
			       ('other-member','org','other','other-sub','other@example.test','member','active');
		INSERT INTO projects (id,org_id,key,name,description,created_at,updated_at) VALUES
			('project','org','OPS','Operations','Make support faster','${at}','${at}'),
			('project-off','off','OPS','Operations','Make support faster','${at}','${at}');
	`);
	const done =
		"Publish an error summary.\n\n## Done when\nThe support report shows all missing fields.\nThe team can open it.";
	await engine.query(
		`
		INSERT INTO work_items (id, org_id, project_id, title, description, disposition, work_kind, risk_level, accountable_owner_type, accountable_owner_id, created_at, updated_at, admission_spec_revision)
		VALUES
			('a-routine','org','project','Summarize support errors',$1,'proposed','operations','medium','user','person',$2,$2,'test'),
			('b-copy','org','project','Summarize support errors',$1,'proposed','operations','low','user','person',$2,$2,'test'),
			('c-risk','org','project','Change support access',$1,'proposed','operations','high','user','person',$2,$2,'test'),
			('d-unclear','org','project','Repair the support process',$1,'proposed','operations','medium','user','person',$2,$2,'test'),
			('e-disabled','off','project-off','Turn on support',$1,'proposed','operations','low','user','person',$2,$2,'test'),
			('f-invalid-cycle','org','project','Publish the billing report',$1,'proposed','operations','low','user','person',$2,$2,'test'),
			('g-explicit-owner','org','project','Change escalation access',$1,'proposed','operations','high','user','person',$2,$2,'test')
	`,
		[done, at],
	);
	await engine.exec(`
		UPDATE work_items SET metadata = '{"factoryCycle":null}'
		WHERE id = 'f-invalid-cycle'
	`);
	judge
		.mockResolvedValueOnce({ choice: "accept", score: 0.96, decider: "Clef" })
		.mockResolvedValueOnce({ choice: "accept", score: 0.5, decider: "Jev" });
	await expect(run(tick)).resolves.toEqual({
		proposals: 6,
		accept: 1,
		duplicate: 1,
		held: 4,
		digests: 0,
	});
	expect(
		await listWorkItemEvents(db, {
			orgId: "org",
			workItemId: "f-invalid-cycle",
		}),
	).toMatchObject([
		{
			eventType: "work.proposal_held",
			payload: {
				proposalVerdict: {
					decision: "hold",
					reason: "The factory cycle record is invalid.",
				},
			},
		},
	]);
	await expect(run(tick + 60_000)).resolves.toEqual({
		proposals: 0,
		digests: 0,
	});
	const accepted = await getWorkItemById(db, "a-routine", "org");
	expect(accepted).toMatchObject({
		disposition: "accepted",
		dispatchState: "ready",
		executorId: "any-local",
		acceptanceContract: {
			doneLooksLike:
				"The support report shows all missing fields.\nThe team can open it.",
		},
	});
	expect(await getWorkItemById(db, "e-disabled", "off")).toMatchObject({
		disposition: "proposed",
		version: 1,
	});
	expect(await getWorkItemById(db, "b-copy", "org")).toMatchObject({
		disposition: "cancelled",
	});
	expect(
		(
			await engine.query(
				"SELECT to_work_item_id FROM work_item_relations WHERE from_work_item_id='b-copy'",
			)
		).rows[0],
	).toEqual({ to_work_item_id: "a-routine" });

	await engine.exec(`
		UPDATE projects SET owner_user_id = 'person' WHERE id = 'project';
		UPDATE work_items SET accountable_owner_type = NULL, accountable_owner_id = NULL
			WHERE id IN ('c-risk', 'd-unclear');
		UPDATE work_items SET accountable_owner_id = 'other' WHERE id = 'g-explicit-owner';
	`);
	using projectRead = vi.spyOn(projects, "getProjectByIdForOrganization");
	using ownerRead = vi.spyOn(members, "getMemberByCanonicalUserId");
	await expect(run(tick + 120_000)).resolves.toMatchObject({
		proposals: 0,
		digests: 2,
	});
	expect(projectRead).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		"org",
		"project",
	);
	expect(ownerRead.mock.calls.map(([, , userId]) => userId)).toEqual([
		"person",
		"other",
	]);
	expect(
		(
			await engine.query(
				"SELECT target_id, metadata->'proposalWorkItemIds' AS item_ids FROM work_interactions ORDER BY target_id",
			)
		).rows,
	).toEqual([
		{ target_id: "other", item_ids: ["g-explicit-owner"] },
		{
			target_id: "person",
			item_ids: ["c-risk", "d-unclear", "f-invalid-cycle"],
		},
	]);
});

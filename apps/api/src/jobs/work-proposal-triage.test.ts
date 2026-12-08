import { expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import {
	acceptWorkItem,
	cancelWorkItem,
	getWorkItemById,
} from "@tedix/db/queries/work-items/crud";
import { listWorkItemEvents } from "@tedix/db/queries/work-items/events";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interactions";
import { reverseProposalVerdict } from "@tedix/db/queries/work-items/proposal-triage";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { runWorkProposalTriage } from "./work-proposal-triage";

const { judge } = vi.hoisted(() => ({ judge: vi.fn() }));
vi.mock("../services/work-proposal-judgment", () => ({
	judgeWorkProposal: judge,
}));

it("dispatches routine proposals, links duplicates, batches holds, and uses owner reversals as labels", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const binding = createD1Facade(sqlite);
	const env = { DB: binding } as unknown as CloudflareEnv;
	const db = createDbClient(binding);
	const at = "2026-12-01T10:00:00.000Z";
	const tick = Date.parse(at);
	const next = "2026-12-01T10:02:00.000Z";
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug, metadata) VALUES
			('org', 'Example', 'example', '{"workProposalTriage":{"digestMinutes":2}}'),
			('off', 'Disabled', 'disabled', '{"workProposalTriage":{"enabled":false}}');
		INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,role,status)
			VALUES ('member','org','person','person-sub','person@example.test','owner','active');
		INSERT INTO projects (id,org_id,key,name,description,created_at,updated_at) VALUES
			('project','org','OPS','Operations','Make support faster','${at}','${at}'),
			('project-off','off','OPS','Operations','Make support faster','${at}','${at}');
	`);
	const insert = sqlite.prepare(`
		INSERT INTO work_items (id, org_id, project_id, title, description, disposition, work_kind, risk_level, accountable_owner_type, accountable_owner_id, created_at, updated_at, admission_spec_revision)
		VALUES (?, ?, ?, ?, ?, 'proposed', 'operations', ?, 'user', 'person', ?, ?, 'test')
	`);
	const done =
		"Publish an error summary.\n\n## Done when\nThe support report shows all missing fields.\nThe team can open it.";
	insert.run(
		"a-routine",
		"org",
		"project",
		"Summarize support errors",
		done,
		"medium",
		at,
		at,
	);
	insert.run(
		"b-copy",
		"org",
		"project",
		"Summarize support errors",
		done,
		"low",
		at,
		at,
	);
	insert.run(
		"c-risk",
		"org",
		"project",
		"Change support access",
		done,
		"high",
		at,
		at,
	);
	insert.run(
		"d-unclear",
		"org",
		"project",
		"Repair the support process",
		done,
		"medium",
		at,
		at,
	);
	insert.run(
		"e-disabled",
		"off",
		"project-off",
		"Turn on support",
		done,
		"low",
		at,
		at,
	);
	judge
		.mockResolvedValueOnce({ choice: "accept", score: 0.96, decider: "Clef" })
		.mockResolvedValueOnce({ choice: "accept", score: 0.5, decider: "Jev" });
	await expect(runWorkProposalTriage(env, tick)).resolves.toMatchObject({
		accept: 1,
		duplicate: 1,
		held: 2,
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
		sqlite
			.prepare(
				"SELECT to_work_item_id FROM work_item_relations WHERE from_work_item_id='b-copy'",
			)
			.get(),
	).toEqual({ to_work_item_id: "a-routine" });

	await expect(
		runWorkProposalTriage(env, Date.parse(next)),
	).resolves.toMatchObject({ proposals: 0, digests: 1 });
	await expect(
		runWorkProposalTriage(env, Date.parse(next)),
	).resolves.toMatchObject({ proposals: 0, digests: 0 });
	const inbox = await listWorkInteractionInbox(db, {
		orgId: "org",
		targetType: "user",
		targetId: "person",
		states: ["open"],
		observedAt: next,
	});
	expect(inbox.data).toHaveLength(1);
	expect(inbox.data[0]?.request.prompt).toContain("/work/items/c-risk");
	expect(inbox.data[0]?.request.prompt).toContain("/work/items/d-unclear");

	const actor = { type: "user", id: "person" } as const;
	await acceptWorkItem(db, {
		orgId: "org",
		workItemId: "d-unclear",
		actor,
		acceptanceContract: {
			version: 1,
			doneLooksLike: "Publish the revised process.",
		},
		acceptedAt: next,
	});
	const openDigests = () =>
		listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "user",
			targetId: "person",
			states: ["open"],
			observedAt: next,
		});
	expect((await openDigests()).data).toEqual([]);
	await expect(
		runWorkProposalTriage(env, Date.parse(next)),
	).resolves.toMatchObject({ digests: 1 });
	const remaining = (await openDigests()).data;
	expect(remaining).toHaveLength(1);
	expect(remaining[0]?.request.prompt).toContain("/work/items/c-risk");
	expect(remaining[0]?.request.prompt).not.toContain("/work/items/d-unclear");
	await cancelWorkItem(db, {
		orgId: "org",
		workItemId: "c-risk",
		actor,
		cancelledAt: next,
	});
	expect((await openDigests()).data).toEqual([]);

	const duplicate = (await getWorkItemById(db, "b-copy", "org"))!;
	await reverseProposalVerdict(db, duplicate, {
		actor: { type: "user", id: "person" },
		expectedVersion: duplicate.version,
		reason: "Different reporting audiences",
		now: next,
	});
	expect(await getWorkItemById(db, "b-copy", "org")).toMatchObject({
		disposition: "proposed",
	});
	expect(
		sqlite
			.prepare(
				"SELECT to_work_item_id FROM work_item_relations WHERE from_work_item_id='b-copy'",
			)
			.get(),
	).toBeUndefined();
	const events = await listWorkItemEvents(db, {
		orgId: "org",
		workItemId: "b-copy",
	});
	expect(events).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ eventType: "work.proposal_reversed" }),
		]),
	);
	insert.run(
		"f-new",
		"org",
		"project",
		"Publish support dates",
		done,
		"low",
		next,
		next,
	);
	judge.mockResolvedValueOnce({
		choice: "decline",
		score: 0.97,
		decider: "Jev",
	});
	await expect(
		runWorkProposalTriage(env, Date.parse(next)),
	).resolves.toMatchObject({ proposals: 1, decline: 1 });
	expect(judge.mock.lastCall?.[2].ownerExamples).toContainEqual(
		expect.objectContaining({
			eventType: "work.proposal_reversed",
			reason: "Different reporting audiences",
		}),
	);
});

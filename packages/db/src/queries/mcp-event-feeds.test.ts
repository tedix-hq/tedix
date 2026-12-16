/**
 * Ledger reads behind the MCP Events poll surface: every Work lifecycle
 * transition becomes exactly one `work.item.state_changed` row, cursors resume
 * after the last row, and no read crosses an organization boundary.
 */
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	getLatestFailedSkillRunPosition,
	listFailedSkillRunEvents,
} from "./skill-runs/reports";
import {
	getLatestWorkApprovalPosition,
	listRequestedWorkApprovalEvents,
} from "./work-items/approval-reads";
import {
	getLatestWorkCommentPosition,
	listWorkCommentEvents,
} from "./work-items/comments";
import {
	getLatestWorkInteractionResponsePosition,
	listWorkInteractionResponseEvents,
	getLatestWorkInteractionPosition,
	listRequestedWorkInteractionEvents,
} from "./work-items/interaction-event-feed";
import { acceptWorkItem } from "./work-items/work-item-accept";
import { cancelWorkItem } from "./work-items/work-item-cancel";
import { completeWorkItem } from "./work-items/work-item-complete";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import {
	getWorkEventHeadSequence,
	listWorkLifecycleEvents,
	listWorkStateChangeEvents,
} from "./work-items/events";

const ORG_A = "org-a";
const ORG_B = "org-b";
const NOW = "2026-10-15T12:00:00.000Z";
const actor = { type: "user" as const, id: "user-1" };

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const seedItem = (id: string, org: string) =>
		sqlite
			.prepare(
				"INSERT INTO work_items(id,org_id,title,disposition,work_kind,created_at,work_class,project_id,accountable_owner_type,accountable_owner_id,admission_spec_revision) VALUES(?,?,?,'proposed','coding',?,'maintenance','project-1','user','user-1','test')",
			)
			.run(id, org, id, NOW);
	return { sqlite, db: createDbClient(createD1Facade(sqlite)), seedItem };
}

describe("work.item.state_changed ledger feed", () => {
	it("yields one row per accept, complete, cancel and attempt settle", async () => {
		const { sqlite, db, seedItem } = fixture();
		seedItem("done", ORG_A);
		seedItem("dropped", ORG_A);
		const start = await getWorkEventHeadSequence(db, ORG_A);
		const contract = { version: 1 as const, doneLooksLike: "Shipped" };
		await acceptWorkItem(db, {
			orgId: ORG_A,
			workItemId: "done",
			acceptanceContract: contract,
			actor,
		});
		sqlite
			.prepare(
				"INSERT INTO work_events(id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES('settle-1',?,'done','attempt-1','attempt.settled','tedi','tedi-1',?,?)",
			)
			.run(
				ORG_A,
				JSON.stringify({ outcome: "succeeded", summary: "private" }),
				NOW,
			);
		await completeWorkItem(db, { orgId: ORG_A, workItemId: "done", actor });
		await cancelWorkItem(db, {
			orgId: ORG_A,
			workItemId: "dropped",
			actor,
			reason: "private reason",
		});

		const rows = await listWorkStateChangeEvents(db, {
			orgId: ORG_A,
			afterSequence: start,
			limit: 50,
		});
		expect(rows.map((row) => [row.workItemId, row.eventType])).toEqual([
			["done", "work.accepted"],
			["done", "attempt.settled"],
			["done", "work.completed"],
			["dropped", "work.cancelled"],
		]);
		expect(rows[1]).toMatchObject({
			attemptId: "attempt-1",
			outcome: "succeeded",
		});
		expect(JSON.stringify(rows)).not.toContain("private");
	});

	it("resumes after a cursor and filters by Work Item", async () => {
		const { db, seedItem } = fixture();
		seedItem("one", ORG_A);
		seedItem("two", ORG_A);
		const contract = { version: 1 as const, doneLooksLike: "Done" };
		await acceptWorkItem(db, {
			orgId: ORG_A,
			workItemId: "one",
			acceptanceContract: contract,
			actor,
		});
		const cursor = await getWorkEventHeadSequence(db, ORG_A);
		await acceptWorkItem(db, {
			orgId: ORG_A,
			workItemId: "two",
			acceptanceContract: contract,
			actor,
		});
		await cancelWorkItem(db, { orgId: ORG_A, workItemId: "one", actor });

		const after = await listWorkStateChangeEvents(db, {
			orgId: ORG_A,
			afterSequence: cursor,
			limit: 50,
		});
		expect(after.map((row) => row.workItemId)).toEqual(["two", "one"]);
		const filtered = await listWorkStateChangeEvents(db, {
			orgId: ORG_A,
			afterSequence: 0,
			workItemId: "one",
			limit: 50,
		});
		expect(filtered.map((row) => row.eventType)).toEqual([
			"work.accepted",
			"work.cancelled",
		]);
	});

	it("never returns another organization's transitions", async () => {
		const { db, seedItem } = fixture();
		seedItem("mine", ORG_A);
		seedItem("theirs", ORG_B);
		const contract = { version: 1 as const, doneLooksLike: "Done" };
		await acceptWorkItem(db, {
			orgId: ORG_B,
			workItemId: "theirs",
			acceptanceContract: contract,
			actor,
		});
		expect(
			await listWorkStateChangeEvents(db, {
				orgId: ORG_A,
				afterSequence: 0,
				limit: 50,
			}),
		).toEqual([]);
		expect(await getWorkEventHeadSequence(db, ORG_A)).toBe(0);
		// Org A's own ledger head does not advance on org B activity.
		await acceptWorkItem(db, {
			orgId: ORG_A,
			workItemId: "mine",
			acceptanceContract: contract,
			actor,
		});
		const rows = await listWorkStateChangeEvents(db, {
			orgId: ORG_A,
			afterSequence: 0,
			limit: 50,
		});
		expect(rows.map((row) => row.workItemId)).toEqual(["mine"]);
	});
});

describe("work.approval.requested ledger feed", () => {
	it("pages ascending by keyset, omits bodies and isolates orgs", async () => {
		const { sqlite, db } = fixture();
		// Seed ledger rows directly; the feed read is under test, not write guards.
		sqlite.exec("DROP TRIGGER work_approval_proposal_insert_guard");
		const insert = sqlite.prepare(
			"INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at) VALUES(?,?,?,1,'admission','admission',?,'tedi','tedi-1','user','user-1','pending','secret rationale','2026-10-16T00:00:00.000Z',?)",
		);
		insert.run("p1", ORG_A, "w1", '{"body":"secret"}', NOW);
		insert.run("p2", ORG_B, "w2", '{"body":"secret"}', NOW);
		insert.run(
			"p3",
			ORG_A,
			"w3",
			'{"body":"secret"}',
			"2026-10-15T12:05:00.000Z",
		);

		const all = await listRequestedWorkApprovalEvents(db, {
			orgId: ORG_A,
			after: null,
			limit: 50,
		});
		expect(all.map((row) => row.id)).toEqual(["p1", "p3"]);
		expect(JSON.stringify(all)).not.toContain("secret");
		const resumed = await listRequestedWorkApprovalEvents(db, {
			orgId: ORG_A,
			after: { at: NOW, id: "p1" },
			limit: 50,
		});
		expect(resumed.map((row) => row.id)).toEqual(["p3"]);
		expect(await getLatestWorkApprovalPosition(db, ORG_A)).toEqual({
			at: "2026-10-15T12:05:00.000Z",
			id: "p3",
		});
	});
});

describe("skill.run.failed ledger feed", () => {
	it("returns only failed runs of the org with a coarse error class", async () => {
		const { sqlite, db } = fixture();
		const insert = sqlite.prepare(
			"INSERT INTO skill_runs(id,organization_id,skill_id,tedi_id,workflow_instance_id,runtime_environment,status,error,completed_at) VALUES(?,?,'skill-1','tedi-1',?,'production',?,?,?)",
		);
		insert.run("r1", ORG_A, "wf1", "failed", "TypeError: secret stack", NOW);
		insert.run("r2", ORG_A, "wf2", "completed", null, NOW);
		insert.run("r3", ORG_B, "wf3", "failed", "boom", NOW);
		insert.run(
			"r4",
			ORG_A,
			"wf4",
			"failed",
			"WORKFLOW_ADMISSION_DENIED: budget",
			"2026-10-15T12:01:00.000Z",
		);

		const rows = await listFailedSkillRunEvents(db, {
			organizationId: ORG_A,
			after: null,
			limit: 50,
		});
		expect(rows.map((row) => [row.id, row.errorClass])).toEqual([
			["r1", "execution"],
			["r4", "admission"],
		]);
		expect(JSON.stringify(rows)).not.toContain("secret");
		expect(
			(
				await listFailedSkillRunEvents(db, {
					organizationId: ORG_A,
					after: { at: NOW, id: "r1" },
					limit: 50,
				})
			).map((row) => row.id),
		).toEqual(["r4"]);
		expect(await getLatestFailedSkillRunPosition(db, ORG_B)).toEqual({
			at: NOW,
			id: "r3",
		});
	});
});

describe("work.item.commented ledger feed", () => {
	it("pages timestamp ties, filters, isolates orgs and omits private content", async () => {
		const { sqlite, db } = fixture();
		expect(await getLatestWorkCommentPosition(db, ORG_A)).toBeNull();
		const insert = sqlite.prepare(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES(?,?,?,?,?,'secret body','{\"private\":\"secret\"}',?)",
		);
		insert.run("c2", ORG_A, "w2", "tedi", "tedi-1", NOW);
		insert.run("c1", ORG_A, "w1", "system", null, NOW);
		insert.run("c3", ORG_B, "w1", "system", null, "2026-10-16T00:00:00.000Z");
		const all = await listWorkCommentEvents(db, {
			orgId: ORG_A,
			after: null,
			limit: 50,
		});
		expect(all.map((row) => row.id)).toEqual(["c1", "c2"]);
		expect(all[0]).toEqual({
			id: "c1",
			workItemId: "w1",
			authorType: "system",
			authorId: null,
			createdAt: NOW,
		});
		expect(JSON.stringify(all)).not.toContain("secret");
		expect(
			(
				await listWorkCommentEvents(db, { orgId: ORG_A, after: null, limit: 1 })
			).map((row) => row.id),
		).toEqual(["c1"]);
		expect(
			(
				await listWorkCommentEvents(db, {
					orgId: ORG_A,
					after: { at: NOW, id: "c1" },
					limit: 50,
				})
			).map((row) => row.id),
		).toEqual(["c2"]);
		expect(
			(
				await listWorkCommentEvents(db, {
					orgId: ORG_A,
					after: null,
					workItemId: "w1",
					authorType: "system",
					limit: 50,
				})
			).map((row) => row.id),
		).toEqual(["c1"]);
		expect(
			await listWorkCommentEvents(db, {
				orgId: ORG_A,
				after: null,
				workItemId: "w1",
				authorType: "tedi",
				limit: 50,
			}),
		).toEqual([]);
		expect(await getLatestWorkCommentPosition(db, ORG_A)).toEqual({
			at: NOW,
			id: "c2",
		});
	});
});

describe("work.interaction.requested ledger feed", () => {
	it("pages timestamp ties, filters, isolates orgs and omits private content", async () => {
		const { sqlite, db } = fixture();
		expect(await getLatestWorkInteractionPosition(db, ORG_A)).toBeNull();
		// Seed ledger rows directly; the feed read is under test, not write guards.
		sqlite.exec("DROP TRIGGER work_interaction_insert_guard");
		const insert = sqlite.prepare(
			"INSERT INTO work_interactions(id,org_id,work_item_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,due_at,metadata,created_at) VALUES(?,?,?,?,?,'secret subject','secret prompt','system','system',?,?,NULL,'{\"private\":\"secret\"}',?)",
		);
		insert.run(
			"i2",
			ORG_A,
			"w2",
			null,
			"handoff",
			"external_agent",
			"Agent:CaseSensitive",
			NOW,
		);
		insert.run("i1", ORG_A, null, "project-1", "question", null, null, NOW);
		insert.run(
			"i3",
			ORG_B,
			"w2",
			null,
			"handoff",
			"external_agent",
			"Agent:CaseSensitive",
			"2026-10-16T00:00:00.000Z",
		);
		const all = await listRequestedWorkInteractionEvents(db, {
			orgId: ORG_A,
			after: null,
			limit: 50,
		});
		expect(all.map((row) => row.id)).toEqual(["i1", "i2"]);
		expect(all[0]).toEqual({
			id: "i1",
			workItemId: null,
			projectId: "project-1",
			kind: "question",
			targetType: null,
			targetId: null,
			creatorType: "system",
			dueAt: null,
			createdAt: NOW,
		});
		expect(JSON.stringify(all)).not.toContain("secret");
		expect(
			(
				await listRequestedWorkInteractionEvents(db, {
					orgId: ORG_A,
					after: null,
					limit: 1,
				})
			).map((row) => row.id),
		).toEqual(["i1"]);
		expect(
			(
				await listRequestedWorkInteractionEvents(db, {
					orgId: ORG_A,
					after: { at: NOW, id: "i1" },
					limit: 50,
				})
			).map((row) => row.id),
		).toEqual(["i2"]);
		expect(
			(
				await listRequestedWorkInteractionEvents(db, {
					orgId: ORG_A,
					after: null,
					workItemId: "w2",
					targetId: "Agent:CaseSensitive",
					kind: "handoff",
					limit: 50,
				})
			).map((row) => row.id),
		).toEqual(["i2"]);
		for (const filter of [
			{ workItemId: "missing" },
			{ targetId: "missing" },
			{ kind: "input" as const },
		])
			expect(
				await listRequestedWorkInteractionEvents(db, {
					orgId: ORG_A,
					after: null,
					...filter,
					limit: 50,
				}),
			).toEqual([]);
		expect(await getLatestWorkInteractionPosition(db, ORG_A)).toEqual({
			at: NOW,
			id: "i2",
		});
	});
});

describe("work.interaction.responded ledger feed", () => {
	it("pages timestamp ties, filters by parent and responder, and selects only public columns", async () => {
		const { sqlite, db } = fixture();
		expect(
			await getLatestWorkInteractionResponsePosition(db, ORG_A),
		).toBeNull();
		// Seed ledger rows directly, including a broken cross-org parent; the feed
		// read is under test, not write guards.
		sqlite.exec(`DROP TRIGGER work_interaction_insert_guard;
			DROP TRIGGER work_interaction_response_insert_guard;`);
		const parent = sqlite.prepare(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at) VALUES(?,?,?,'question','secret','secret','user','u',?)",
		);
		parent.run("i1", ORG_A, "w1", NOW);
		parent.run("i2", ORG_A, "w2", NOW);
		parent.run("i3", ORG_B, "w1", NOW);
		const insert = sqlite.prepare(
			"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,metadata,artifact_ref,responded_at) VALUES(?,?,?,1,? ,?,'actor','secret','answer','{\"private\":\"secret\"}','secret',?)",
		);
		insert.run("r2", ORG_A, "i2", "f2", "tedi", NOW);
		insert.run("r1", ORG_A, "i1", "f1", "user", NOW);
		insert.run(
			"r3",
			ORG_A,
			"i1",
			"f3",
			"external_agent",
			"2026-10-16T00:00:00.000Z",
		);
		insert.run("r4", ORG_B, "i3", "f4", "user", "2026-10-17T00:00:00.000Z");
		// A broken cross-org parent reference must not join by id alone.
		insert.run("r5", ORG_A, "i3", "f5", "user", NOW);
		const base = { orgId: ORG_A, after: null, limit: 50 };
		const rows = await listWorkInteractionResponseEvents(db, base);
		expect(rows.map((row) => row.id)).toEqual(["r1", "r2", "r3"]);
		expect(rows[0]).toEqual({
			id: "r1",
			interactionId: "i1",
			workItemId: "w1",
			responderType: "user",
			responderId: "actor",
			respondedAt: NOW,
		});
		expect(JSON.stringify(rows)).not.toContain("secret");
		expect(
			(await listWorkInteractionResponseEvents(db, { ...base, limit: 1 })).map(
				(row) => row.id,
			),
		).toEqual(["r1"]);
		expect(
			(
				await listWorkInteractionResponseEvents(db, {
					...base,
					after: { at: NOW, id: "r1" },
				})
			).map((row) => row.id),
		).toEqual(["r2", "r3"]);
		expect(
			(
				await listWorkInteractionResponseEvents(db, {
					...base,
					requestId: "i1",
					workItemId: "w1",
					responderType: "external_agent",
				})
			).map((row) => row.id),
		).toEqual(["r3"]);
		expect(
			await listWorkInteractionResponseEvents(db, {
				...base,
				workItemId: "w2",
				responderType: "user",
			}),
		).toEqual([]);
		expect(await getLatestWorkInteractionResponsePosition(db, ORG_A)).toEqual({
			at: "2026-10-16T00:00:00.000Z",
			id: "r3",
		});
	});
});

describe("Work Item created, assigned and closed ledger feeds", () => {
	it("projects creation, executor changes and closure per organization", async () => {
		const { sqlite, db, seedItem } = fixture();
		seedItem("item", ORG_A);
		seedItem("other", ORG_B);
		const start = await getWorkEventHeadSequence(db, ORG_A);
		const created = sqlite.prepare(
			"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES(?,?,?,'work.created','user','user-1',?,?)",
		);
		created.run(
			"created-a",
			ORG_A,
			"item",
			JSON.stringify({ executor: { type: "external_agent", id: "codex" } }),
			NOW,
		);
		created.run("created-b", ORG_B, "other", "{}", NOW);
		const accepted = await acceptWorkItem(db, {
			orgId: ORG_A,
			workItemId: "item",
			acceptanceContract: { version: 1, doneLooksLike: "Done" },
			actor,
		});
		// The same executor again is not a new assignment.
		const moved = await updateWorkItemSpecification(db, {
			orgId: ORG_A,
			workItemId: "item",
			actor,
			executorReference: { type: "external_agent", id: "claude-code" },
			expectedWorkItemVersion: accepted.version,
		});
		await updateWorkItemSpecification(db, {
			orgId: ORG_A,
			workItemId: "item",
			actor,
			executorReference: { type: "external_agent", id: "claude-code" },
			expectedWorkItemVersion: moved.version,
		});
		await completeWorkItem(db, { orgId: ORG_A, workItemId: "item", actor });
		const read = (
			kind: "created" | "assigned" | "closed",
			executorId?: string,
		) =>
			listWorkLifecycleEvents(db, {
				orgId: ORG_A,
				kind,
				afterSequence: start,
				executorId,
				limit: 50,
			});

		expect((await read("created")).map((row) => row.id)).toEqual(["created-a"]);
		expect(
			(await read("assigned")).map((row) => [
				row.previousExecutorId,
				row.executorId,
			]),
		).toEqual([
			[null, "codex"],
			// Acceptance put the executor-less item on the default lane.
			["any-local", "claude-code"],
		]);
		expect((await read("assigned", "codex")).map((row) => row.id)).toEqual([
			"created-a",
		]);
		expect((await read("closed")).map((row) => row.eventType)).toEqual([
			"work.completed",
		]);
	});
});

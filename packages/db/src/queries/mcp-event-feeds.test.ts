import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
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
const LATER = "2026-10-16T00:00:00.000Z";
const actor = { type: "user" as const, id: "user-1" };
const firstPage = { orgId: ORG_A, after: null, limit: 50 };

async function fixture() {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'Org A', 'org-a'), ('org-b', 'Org B', 'org-b');
		INSERT INTO projects (id, org_id, key, name, created_at) VALUES ('project-1', 'org-a', 'ONE', 'One', '${NOW}'), ('project-2', 'org-b', 'TWO', 'Two', '${NOW}');
	`);
	const seedItem = (id: string, org: string) =>
		engine.query(
			"INSERT INTO work_items(id,org_id,title,disposition,work_kind,created_at,work_class,project_id,accountable_owner_type,accountable_owner_id,admission_spec_revision) VALUES($1,$2,$1,'proposed','coding',$3,'maintenance',$4,'user','user-1','test')",
			[id, org, NOW, org === ORG_A ? "project-1" : "project-2"],
		);
	const accept = (workItemId: string, orgId = ORG_A) =>
		acceptWorkItem(db, {
			orgId,
			workItemId,
			acceptanceContract: { version: 1, doneLooksLike: "Done" },
			actor,
		});
	return { engine, db, seedItem, accept };
}

describe("work.item.state_changed ledger feed", () => {
	it("resumes after the tenant's ledger head and emits each transition once", async () => {
		const { engine, db, seedItem, accept } = await fixture();
		await seedItem("done", ORG_A);
		await seedItem("dropped", ORG_A);
		await seedItem("foreign", ORG_B);
		await accept("done");
		const cursor = await getWorkEventHeadSequence(db, ORG_A);
		await accept("foreign", ORG_B);
		expect(await getWorkEventHeadSequence(db, ORG_A)).toBe(cursor);

		await engine.exec(
			"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard",
		);
		await engine.query(
			"INSERT INTO work_attempts (id, org_id, work_item_id, executor_type, executor_id, attempt_number, started_at, heartbeat_at, runtime_state, outcome, finished_at) VALUES ('attempt-1', $1, 'done', 'tedi', 'tedi-1', 1, $2, $2, 'finished', 'succeeded', $2)",
			[ORG_A, NOW],
		);
		await engine.exec(
			"ALTER TABLE work_attempts ENABLE TRIGGER work_attempt_admission_insert_guard",
		);
		await engine.query(
			"INSERT INTO work_events(id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES('settle-1',$1,'done','attempt-1','attempt.settled','tedi','tedi-1',$2,$3)",
			[
				ORG_A,
				JSON.stringify({ outcome: "succeeded", summary: "private" }),
				NOW,
			],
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
			afterSequence: cursor,
			limit: 50,
		});
		expect(rows).toMatchObject([
			{
				workItemId: "done",
				eventType: "attempt.settled",
				attemptId: "attempt-1",
				outcome: "succeeded",
			},
			{ workItemId: "done", eventType: "work.completed" },
			{ workItemId: "dropped", eventType: "work.cancelled" },
		]);
		expect(JSON.stringify(rows)).not.toContain("private");
		const filtered = await listWorkStateChangeEvents(db, {
			orgId: ORG_A,
			afterSequence: 0,
			workItemId: "done",
			limit: 50,
		});
		expect(filtered.map((row) => row.eventType)).toEqual([
			"work.accepted",
			"attempt.settled",
			"work.completed",
		]);
	});
});

describe("work.approval.requested ledger feed", () => {
	it("pages ascending by keyset, omits bodies and isolates orgs", async () => {
		const { engine, db, seedItem } = await fixture();
		await engine.exec(
			"DROP TRIGGER work_approval_proposal_insert_guard ON work_approval_proposals",
		);
		await seedItem("w1", ORG_A);
		await seedItem("w2", ORG_B);
		await seedItem("w3", ORG_A);
		const insert = (...params: unknown[]) =>
			engine.query(
				`INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at) VALUES($1,$2,$3,1,'admission','admission','{"body":"secret"}','tedi','tedi-1','user','user-1','pending','secret rationale','2026-10-17T00:00:00.000Z',$4)`,
				params,
			);
		await insert("p3", ORG_A, "w3", NOW);
		await insert("p1", ORG_A, "w1", NOW);
		await insert("p2", ORG_B, "w2", LATER);

		const page = await listRequestedWorkApprovalEvents(db, {
			...firstPage,
			limit: 1,
		});
		expect(page.map((row) => row.id)).toEqual(["p1"]);
		const resumed = await listRequestedWorkApprovalEvents(db, {
			...firstPage,
			after: { at: page[0]!.createdAt, id: page[0]!.id },
		});
		expect(resumed.map((row) => row.id)).toEqual(["p3"]);
		expect(JSON.stringify([...page, ...resumed])).not.toContain("secret");
		expect(await getLatestWorkApprovalPosition(db, ORG_A)).toEqual({
			at: NOW,
			id: "p3",
		});
	});
});

describe("skill.run.failed ledger feed", () => {
	it("returns only failed runs of the org with a coarse error class", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`
			INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1','org-a','One','one'), ('tedi-2','org-b','Two','two');
			INSERT INTO skill_entries (id, organization_id, tedi_id, title, content) VALUES ('skill-1','org-a','tedi-1','One','fixture'), ('skill-2','org-b','tedi-2','Two','fixture');
		`);
		const insert = (...params: unknown[]) =>
			engine.query(
				"INSERT INTO skill_runs(skill_revision, id,organization_id,skill_id,tedi_id,workflow_instance_id,runtime_environment,status,error,completed_at) VALUES(1, $1,$2,CASE WHEN $2 = 'org-a' THEN 'skill-1' ELSE 'skill-2' END,CASE WHEN $2 = 'org-a' THEN 'tedi-1' ELSE 'tedi-2' END,$3,'production',$4,$5,$6)",
				params,
			);
		await insert("r1", ORG_A, "wf1", "failed", "TypeError: secret stack", NOW);
		await insert("r2", ORG_A, "wf2", "completed", null, NOW);
		await insert("r3", ORG_B, "wf3", "failed", "boom", NOW);
		await insert(
			"r4",
			ORG_A,
			"wf4",
			"failed",
			"WORKFLOW_ADMISSION_DENIED: budget",
			"2026-10-15T12:01:00.000Z",
		);

		const page = { organizationId: ORG_A, after: null, limit: 50 };
		const rows = await listFailedSkillRunEvents(db, page);
		expect(rows.map((row) => [row.id, row.errorClass])).toEqual([
			["r1", "execution"],
			["r4", "admission"],
		]);
		expect(JSON.stringify(rows)).not.toContain("secret");
		const resumed = await listFailedSkillRunEvents(db, {
			...page,
			after: { at: NOW, id: "r1" },
		});
		expect(resumed.map((row) => row.id)).toEqual(["r4"]);
		expect(await getLatestFailedSkillRunPosition(db, ORG_B)).toEqual({
			at: NOW,
			id: "r3",
		});
	});
});

describe("work.item.commented ledger feed", () => {
	it("pages timestamp ties, filters, isolates orgs and omits private content", async () => {
		const { engine, db, seedItem } = await fixture();
		await seedItem("w1", ORG_A);
		await seedItem("w2", ORG_A);
		await seedItem("w3", ORG_B);
		const insert = (...params: unknown[]) =>
			engine.query(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES($1,$2,$3,$4,$5,'secret body','{\"private\":\"secret\"}',$6)",
				params,
			);
		await insert("c2", ORG_A, "w2", "tedi", "tedi-1", NOW);
		await insert("c1", ORG_A, "w1", "system", null, NOW);
		await insert("c3", ORG_B, "w3", "system", null, LATER);

		const page = await listWorkCommentEvents(db, { ...firstPage, limit: 1 });
		expect(page.map((row) => row.id)).toEqual(["c1"]);
		const resumed = await listWorkCommentEvents(db, {
			...firstPage,
			after: { at: page[0]!.createdAt, id: page[0]!.id },
		});
		expect(resumed.map((row) => row.id)).toEqual(["c2"]);
		expect(JSON.stringify([...page, ...resumed])).not.toContain("secret");
		const mismatched = await listWorkCommentEvents(db, {
			...firstPage,
			workItemId: "w1",
			authorType: "tedi",
		});
		expect(mismatched).toEqual([]);
		expect(await getLatestWorkCommentPosition(db, ORG_A)).toEqual({
			at: NOW,
			id: "c2",
		});
	});
});

describe("work.interaction.requested ledger feed", () => {
	it("pages timestamp ties, filters, isolates orgs and omits private content", async () => {
		const { engine, db, seedItem } = await fixture();
		await seedItem("w1", ORG_A);
		await seedItem("w2", ORG_A);
		await seedItem("w3", ORG_B);
		await engine.exec(
			"DROP TRIGGER work_interaction_insert_guard ON work_interactions",
		);
		const insert = (...params: unknown[]) =>
			engine.query(
				`INSERT INTO work_interactions(id,org_id,work_item_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,metadata,created_at) VALUES($1,$2,$3,$4,$5,'secret subject','secret prompt','system','system',$6,$7,'{"private":"secret"}',$8)`,
				params,
			);
		const handoff = (id: string, orgId: string, at: string) =>
			insert(
				id,
				orgId,
				orgId === ORG_A ? "w2" : "w3",
				null,
				"handoff",
				"external_agent",
				"Agent:CaseSensitive",
				at,
			);
		await handoff("i2", ORG_A, NOW);
		await insert("i1", ORG_A, null, "project-1", "question", null, null, NOW);
		await handoff("i3", ORG_B, LATER);

		const page = await listRequestedWorkInteractionEvents(db, {
			...firstPage,
			limit: 1,
		});
		expect(page.map((row) => row.id)).toEqual(["i1"]);
		const resumed = await listRequestedWorkInteractionEvents(db, {
			...firstPage,
			after: { at: page[0]!.createdAt, id: page[0]!.id },
		});
		expect(resumed.map((row) => row.id)).toEqual(["i2"]);
		expect(JSON.stringify([...page, ...resumed])).not.toContain("secret");
		for (const filter of [
			{ workItemId: "missing" },
			{ targetId: "agent:casesensitive" },
			{ kind: "input" as const },
		]) {
			expect(
				await listRequestedWorkInteractionEvents(db, {
					...firstPage,
					...filter,
				}),
				JSON.stringify(filter),
			).toEqual([]);
		}
		expect(await getLatestWorkInteractionPosition(db, ORG_A)).toEqual({
			at: NOW,
			id: "i2",
		});
	});
});

describe("work.interaction.responded ledger feed", () => {
	it("pages timestamp ties, filters by parent and responder, and selects only public columns", async () => {
		const { engine, db, seedItem } = await fixture();
		await seedItem("w1", ORG_A);
		await seedItem("w2", ORG_A);
		await seedItem("w3", ORG_B);
		expect(
			await getLatestWorkInteractionResponsePosition(db, ORG_A),
		).toBeNull();
		await engine.exec(`DROP TRIGGER work_interaction_insert_guard ON work_interactions;
			DROP TRIGGER work_interaction_response_insert_guard ON work_interaction_responses;`);
		const parent = (...params: unknown[]) =>
			engine.query(
				"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at) VALUES($1,$2,$3,'question','secret','secret','user','u',$4)",
				params,
			);
		await parent("i1", ORG_A, "w1", NOW);
		await parent("i2", ORG_A, "w2", NOW);
		await parent("i3", ORG_B, "w3", NOW);
		const insert = (...params: unknown[]) =>
			engine.query(
				"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,metadata,artifact_ref,responded_at) VALUES($1,$2,$3,1,$4 ,$5,'actor','secret','answer','{\"private\":\"secret\"}','secret',$6)",
				params,
			);
		await insert("r2", ORG_A, "i2", "f2", "tedi", NOW);
		await insert("r1", ORG_A, "i1", "f1", "user", NOW);
		await insert("r3", ORG_A, "i1", "f3", "external_agent", LATER);
		await insert("r4", ORG_B, "i3", "f4", "user", "2026-10-17T00:00:00.000Z");
		// Postgres rejects a response that points at another tenant's request.
		await expect(
			insert("r5", ORG_A, "i3", "f5", "user", NOW),
		).rejects.toMatchObject({
			code: "23503",
			constraint: "fk_work_interaction_response_request",
		});
		const page = await listWorkInteractionResponseEvents(db, {
			...firstPage,
			limit: 1,
		});
		expect(page.map((row) => row.id)).toEqual(["r1"]);
		const resumed = await listWorkInteractionResponseEvents(db, {
			...firstPage,
			after: { at: page[0]!.respondedAt, id: page[0]!.id },
		});
		expect(resumed.map((row) => row.id)).toEqual(["r2", "r3"]);
		expect(JSON.stringify([...page, ...resumed])).not.toContain("secret");
		const forWork = await listWorkInteractionResponseEvents(db, {
			...firstPage,
			workItemId: "w2",
		});
		expect(forWork.map((row) => [row.id, row.workItemId])).toEqual([
			["r2", "w2"],
		]);
		const mismatched = await listWorkInteractionResponseEvents(db, {
			...firstPage,
			requestId: "i2",
			responderType: "user",
		});
		expect(mismatched).toEqual([]);
		expect(await getLatestWorkInteractionResponsePosition(db, ORG_A)).toEqual({
			at: LATER,
			id: "r3",
		});
	});
});

describe("Work Item created, assigned and closed ledger feeds", () => {
	it("projects creation, executor changes and closure per organization", async () => {
		const { engine, db, seedItem, accept } = await fixture();
		await seedItem("item", ORG_A);
		await seedItem("other", ORG_B);
		const start = await getWorkEventHeadSequence(db, ORG_A);
		const created = (...params: unknown[]) =>
			engine.query(
				"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES($1,$2,$3,'work.created','user','user-1',$4,$5)",
				params,
			);
		await created(
			"created-a",
			ORG_A,
			"item",
			JSON.stringify({ executor: { type: "external_agent", id: "codex" } }),
			NOW,
		);
		await created("created-b", ORG_B, "other", "{}", NOW);
		const accepted = await accept("item");
		const assign = (expectedWorkItemVersion: number) =>
			updateWorkItemSpecification(db, {
				orgId: ORG_A,
				workItemId: "item",
				actor,
				executorReference: { type: "external_agent", id: "claude-code" },
				expectedWorkItemVersion,
			});
		const moved = await assign(accepted.version);
		// The same executor again is not a new assignment.
		await assign(moved.version);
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

import { createRouterClient } from "@orpc/server";
import type { LessonTriggers } from "@tedix/api-contract/schemas/agent-session-lessons";
import { listApprovedAgentLessons } from "@tedix/db/queries/memory-graph/agent-lessons";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import type { BaseContext } from "../rpc/orpc";
import { rulesContractRouter } from "../rpc/routers/rules";
import {
	backfillTriggers,
	recallDispatchBrief,
	recordIncident,
	triggersOf,
	updateTriggers,
} from "./situational-recall";
const { model } = vi.hoisted(() => ({ model: vi.fn() }));
vi.mock("./lesson-distiller", () => ({ runDistillModel: model }));
const org = "11111111-1111-4111-8111-111111111111";
const project = "22222222-2222-4222-8222-222222222222";
const lesson = "33333333-3333-4333-8333-333333333333";
async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, org);
	await engine.query(
		"INSERT INTO projects (id,org_id,key,name,created_at) VALUES ($1,$2,'EX','Example','2026-01-01T00:00:00Z')",
		[project, org],
	);
	await engine.query(
		"INSERT INTO memory_facts (id,organization_id,topic_key,content,fact_type,status,review_status,use_policy,visibility,created_at,metadata) VALUES ($1,$2,'learning-feed:example','Check the companion configuration.','preference','active','confirmed','can_use_as_instruction','org','2026-01-01T00:00:00Z',$3)",
		[
			lesson,
			org,
			JSON.stringify({
				learningFeed: {
					scope: { repo: "general", harness: "general", topic: "general" },
				},
			}),
		],
	);
	await engine.query(
		`INSERT INTO organization_members (id,organization_id,user_id,email,role,status,kind) VALUES
		 ('m1',$1,'example-user','owner@example.test','owner','active','human'),
		 ('m2',$1,'member-user','member@example.test','member','active','human')`,
		[org],
	);
	const caller = (sub = "example-user", extra: Partial<BaseContext> = {}) =>
		({
			db,
			authType: "user",
			user: { sub, roles: [], permissions: [] },
			env: { ENVIRONMENT: "test" },
			headers: new Headers(),
			url: new URL("https://api.example.test"),
			organizationId: org,
			...extra,
		}) as BaseContext;
	const context = caller();
	const inUse = async (id = lesson) => {
		const rows = await listApprovedAgentLessons(
			db,
			{ organizationId: org },
			"learning-feed:",
			{ viewerUserId: "example-user" },
		);
		const row = rows.find((r) => r.id === id)!;
		return { text: row.content, triggers: triggersOf(row.metadata), row };
	};
	return { engine, caller, context, inUse };
}
it("keeps a team rule's triggers in use until an owner approves an agent's or member's change", async () => {
	const { caller, context, inUse } = await fixture();
	const owner = createRouterClient(rulesContractRouter, { context });
	const first: LessonTriggers = { commands: ["deploy"] };
	const muted: LessonTriggers = { repos: ["example.test/none"] };
	expect(await updateTriggers(context, org, lesson, first)).toMatchObject({
		updated: 1,
		waitingForApproval: false,
	});
	const before = await inUse();
	// The nightly run replaces only lessons nobody decided on.
	expect(before.row.metadata).toMatchObject({
		memoryLifecycle: { lastReview: { operation: "triggers" } },
	});
	for (const other of [
		caller("member-user"),
		caller("example-user", { externalAgentPrincipalId: "agent-1" }),
		caller("example-user", { ownerHostSessionId: "session-1" }),
		caller("example-user", { identityIsRemembered: true }),
	]) {
		expect(await updateTriggers(other, org, lesson, muted)).toMatchObject({
			updated: 0,
			waitingForApproval: true,
		});
		expect((await inUse()).triggers).toEqual(first);
	}
	const waiting = (await owner.list({ state: "pending" })).rules[0]!;
	expect(waiting).toMatchObject({
		id: lesson,
		state: "active",
		triggers: first,
		proposal: { text: before.text, triggers: muted },
	});
	const change = { ruleId: lesson, expectedRevision: waiting.revision };
	await expect(
		createRouterClient(rulesContractRouter, {
			context: caller("member-user"),
		}).approve(change),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(await owner.approve(change)).toMatchObject({
		state: "active",
		triggers: muted,
		proposal: null,
	});
	const after = await inUse();
	expect(after.text).toBe(before.text);
	// Approving triggers does not turn a learned rule into a written one.
	expect(after.row.metadata?.learningFeed).toEqual({
		...(before.row.metadata?.learningFeed as object),
		triggers: muted,
	});
});

it("keeps who approved an older rule when its triggers change", async () => {
	const { engine, context } = await fixture();
	const owner = createRouterClient(rulesContractRouter, { context });
	await engine.query(
		`UPDATE memory_facts SET metadata = metadata || '{"memoryLifecycle":{"lastReview":{"actorId":"earlier-owner","operation":"approve","at":"2026-06-01T00:00:00.000Z"}}}' WHERE id = $1`,
		[lesson],
	);
	const { approval } = await owner.get({ ruleId: lesson });
	expect(approval).toMatchObject({ actorId: "earlier-owner", surface: null });
	await updateTriggers(context, org, lesson, { commands: ["deploy"] });
	expect((await owner.get({ ruleId: lesson })).approval).toEqual(approval);
});

it("refuses to approve waiting triggers read before an admin or a backfill changed the ones in use", async () => {
	const { caller, context, inUse } = await fixture();
	const owner = createRouterClient(rulesContractRouter, { context });
	const waiting = { repos: ["example.test/none"] };
	await updateTriggers(caller("member-user"), org, lesson, waiting);
	const approveAfter = async (change: () => Promise<unknown>) => {
		const read = await owner.get({ ruleId: lesson });
		expect(read.proposal?.triggers).toEqual(waiting);
		await change();
		await expect(
			owner.approve({ ruleId: lesson, expectedRevision: read.revision }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const now = await owner.get({ ruleId: lesson });
		expect(now.revision).toBe(read.revision + 1);
		return (await inUse()).triggers;
	};
	model.mockResolvedValue('{"keywords":["configuration"]}');
	expect(await approveAfter(() => backfillTriggers(context, org, 10))).toEqual({
		keywords: ["configuration"],
	});
	const newer = { commands: ["deploy"] };
	expect(
		await approveAfter(() => updateTriggers(context, org, lesson, newer)),
	).toEqual(newer);
});

it("keeps waiting triggers and waiting text apart until both are approved", async () => {
	const { caller, context, inUse } = await fixture();
	const owner = createRouterClient(rulesContractRouter, { context });
	const member = caller("member-user");
	const triggers = { keywords: ["companion"] };
	await updateTriggers(member, org, lesson, triggers);
	let rule = await owner.get({ ruleId: lesson });
	rule = await createRouterClient(rulesContractRouter, {
		context: member,
	}).update({
		ruleId: lesson,
		expectedRevision: rule.revision,
		text: "Check both configurations.",
	});
	expect(rule.proposal).toMatchObject({
		text: "Check both configurations.",
		triggers,
	});
	rule = await owner.update({
		ruleId: lesson,
		expectedRevision: rule.revision,
		text: "Check the companion file.",
	});
	expect(rule).toMatchObject({
		text: "Check the companion file.",
		triggers: null,
		proposal: { text: "Check the companion file.", triggers },
	});
	rule = await owner.update({
		ruleId: lesson,
		expectedRevision: rule.revision,
		text: rule.text,
	});
	expect(rule.proposal).toBeNull();
	expect((await inUse()).triggers).toBeUndefined();
});

it("changes a person's own triggers at once and still backfills a team rule", async () => {
	const { engine, caller, inUse } = await fixture();
	const own = "44444444-4444-4444-8444-444444444444";
	await engine.query(
		"INSERT INTO memory_facts (id,organization_id,topic_key,content,fact_type,status,review_status,use_policy,visibility,metadata) VALUES ($1,$2,'learning-feed:own','Prefer short answers.','preference','active','confirmed','can_use_as_instruction','private',$3)",
		[
			own,
			org,
			JSON.stringify({ learningFeed: { ownerUserId: "example-user" } }),
		],
	);
	const agent = caller("example-user", {
		externalAgentPrincipalId: "agent-1",
	});
	expect(
		await updateTriggers(agent, org, own, { keywords: ["answer"] }),
	).toMatchObject({ updated: 1, waitingForApproval: false });
	expect((await inUse(own)).triggers).toEqual({ keywords: ["answer"] });
	expect((await inUse(own)).row.metadata).not.toHaveProperty("memoryLifecycle");
	await expect(
		updateTriggers(caller("member-user"), org, own, {}),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	model.mockResolvedValue('{"keywords":["configuration"]}');
	expect(await backfillTriggers(agent, org, 10)).toEqual({
		updated: 1,
		remaining: 0,
	});
	expect((await inUse()).triggers).toEqual({ keywords: ["configuration"] });
	// A rule widened to the team keeps its first owner, who may be a member.
	await engine.query("UPDATE memory_facts SET visibility='org' WHERE id=$1", [
		own,
	]);
	expect(await updateTriggers(agent, org, own, {})).toMatchObject({
		waitingForApproval: true,
	});
	expect((await inUse(own)).triggers).toEqual({ keywords: ["answer"] });
});
it("prefixes a dispatched lane without hooks and never shares a sender's private lesson", async () => {
	const { context, engine } = await fixture();
	await updateTriggers(context, org, lesson, {
		pathGlobs: ["apps/*/worker.jsonc"],
	});
	await engine.query(
		"INSERT INTO memory_facts (id,organization_id,topic_key,content,fact_type,status,review_status,use_policy,visibility,metadata) VALUES ('private',$1,'learning-feed:private','Private sender preference.','preference','active','confirmed','can_use_as_instruction','private',$2)",
		[
			org,
			JSON.stringify({
				learningFeed: {
					ownerUserId: "example-user",
					triggers: { keywords: ["worker"] },
				},
			}),
		],
	);
	const result = await recallDispatchBrief(context, org, {
		brief: "Edit apps/example/worker.jsonc",
		harness: "codex",
		targetUserId: "other-user",
	});
	expect(result.prompt).toContain("Confirm you applied");
	expect(result.prompt).not.toContain("Private sender preference");
	expect(result.lessonRecall.lessonIds).toEqual([lesson]);
});

it("reuses an opaque incident's lesson link across harnesses without exposing another reporter's personal incident", async () => {
	const { context } = await fixture();
	const first = {
		eventId: "opaque-first",
		reason: "Provider plan rejected",
		occurredAt: "2026-10-17T00:00:00Z",
		lessonIds: [lesson],
		projectId: project,
		actor: {
			sessionId: "codex:first",
			harness: "codex",
			hookTrust: "trusted" as const,
			dispatchPath: "example",
			delivery: "observed" as const,
		},
	};
	expect((await recordIncident(context, org, first)).workItemIds).toEqual([]);
	const again = {
		...first,
		eventId: "opaque-again",
		occurredAt: "2026-10-17T00:01:00Z",
		lessonIds: [],
		actor: {
			...first.actor,
			sessionId: "claude:second",
			harness: "claude-code",
			hookTrust: "unknown" as const,
			delivery: "absent" as const,
		},
	};
	const recurrence = await recordIncident(context, org, again);
	expect(recurrence.lessonIds).toEqual([lesson]);
	expect(recurrence.workItemIds).toHaveLength(1);
	const otherReporter = {
		...context,
		user: { sub: "other-user" },
	} as BaseContext;
	const privateLink = await recordIncident(otherReporter, org, {
		...again,
		eventId: "other-reporter",
		actor: { ...again.actor, sessionId: "other-session" },
	});
	expect(privateLink.lessonIds).toEqual([]);
	expect(privateLink.workItemIds).toEqual([]);
	const machine = {
		...context,
		authType: "apikey",
		user: undefined,
		apiKey: { id: "example-key" },
	} as BaseContext;
	const machineLink = await recordIncident(machine, org, {
		...again,
		eventId: "machine-reporter",
		actor: { ...again.actor, sessionId: "machine-session" },
	});
	expect(machineLink.lessonIds).toEqual([]);
	expect(machineLink.workItemIds).toEqual([]);
});

it("reuses a legacy recovery proposal even when the pass writes a new incident summary", async () => {
	const { caller, context, engine } = await fixture();
	await engine.query(
		"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('river',$1,'River','river','active')",
		[org],
	);
	const first = {
		eventId: "first-recovery",
		reason: "An item was reported ready despite a drop decision",
		occurredAt: "2026-10-17T00:00:00Z",
		lessonIds: [lesson],
		projectId: project,
		actor: {
			sessionId: "continuity:project:first",
			harness: "tedix",
			hookTrust: "untrusted" as const,
			dispatchPath: "bounded-recovery",
			delivery: "unknown" as const,
		},
	};
	const [id] = (await recordIncident(context, org, first)).workItemIds;
	expect(await getWorkItemById(context.db, id!, org)).toMatchObject({
		stewardId: null,
		disposition: "proposed",
	});

	const tedi = caller("example-user", {
		authType: "tedi",
		user: undefined,
		tediId: "river",
	});
	const recurrence = await recordIncident(tedi, org, {
		...first,
		eventId: "second-recovery",
		reason: "Readiness ranked work that the owner had put on hold",
		actor: { ...first.actor, sessionId: "continuity:project:another" },
	});
	expect(recurrence.workItemIds).toEqual([id]);
	expect(await getWorkItemById(context.db, id!, org)).toMatchObject({
		stewardType: "tedi",
		stewardId: "river",
		disposition: "proposed",
	});
});

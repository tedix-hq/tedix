import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { learningInteractionEvents } from "@tedix/db/schema-pg/tables/evaluations";
import { memoryDomains, memoryFacts } from "@tedix/db/schema-pg/tables/memory";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { listApprovedAgentLessons } from "@tedix/db/queries/memory-graph/agent-lessons";
import { lexicalRecall } from "@tedix/db/queries/memory-graph/lexical-recall";
import { listRuleMiningGuards } from "@tedix/db/queries/memory-graph/rules";
import {
	organizationMemoryWriter,
	storeOrganizationMemoryReview,
} from "../../services/organization-memory-binding";
import { AGENT_SESSION_IMPORT_LEARNING_SURFACE } from "../../services/agent-session-decision-import";
import { isReplaceableLesson } from "../../services/learning-feed-lessons";
import { prepareOwners } from "../../services/lesson-plan";
import { lastingRules } from "../../services/lesson-reduce";
import { selectSessionLessons } from "./agent-session-lesson-selectors";
import type { BaseContext } from "../orpc";
import { promote, review } from "./memory-graph/review-lifecycle";
import { rulesContractRouter } from "./rules";

async function fixture() {
	const sqlite = await migratedCoreFixture();
	await seedCoreOrganizations(sqlite.db, "org-1", "org-2");

	await sqlite.engine
		.exec(`INSERT INTO organization_members(id,organization_id,user_id,email,role,status,kind) VALUES
 ('m1','org-1','owner','owner@example.test','owner','active','human'),
 ('m2','org-1','member','member@example.test','member','active','human'),
 ('m3','org-2','foreign','foreign@example.test','owner','active','human');
		${signInIdentities({ owner: "owner-sub", member: "member-sub", foreign: "foreign-sub" })}`);
	const db = sqlite.db;
	const context = (
		sub = "owner-sub",
		extra: Partial<BaseContext> = {},
	): BaseContext =>
		({
			db,
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			headers: new Headers(),
			url: new URL("https://api.example.test"),
			organizationId: "org-1",
			authType: "user",
			user: { sub, roles: [], permissions: [] },
			...extra,
		}) as BaseContext;
	const client = (sub = "owner-sub", extra: Partial<BaseContext> = {}) =>
		createRouterClient(rulesContractRouter, { context: context(sub, extra) });
	const delivered = async (viewerUserId = "owner", budgetBytes = 12000) =>
		selectSessionLessons(
			await listApprovedAgentLessons(
				db,
				{ organizationId: "org-1" },
				"learning-feed:",
				{ viewerUserId },
			),
			{ harness: "codex", budgetBytes },
		).lessons;
	return { sqlite, db, context, client, delivered };
}

for (const scope of ["organization", "personal"] as const)
	describe(`${scope} rule tools`, () => {
		it("create_rule saves written provenance and delivers through the existing session selector", async () => {
			const f = await fixture();
			const rule = await f.client().create({
				scope,
				text: "Use plain language in reports.",
				reason: "Shared understanding",
				source: "conversation://example",
			});
			expect(rule).toMatchObject({
				state: "active",
				origin: "written",
				reason: "Shared understanding",
				source: "conversation://example",
				revision: 1,
			});
			expect((await f.delivered()).map((l) => l.id)).toContain(rule.id);
			expect((await f.delivered("member")).some((l) => l.id === rule.id)).toBe(
				scope === "organization",
			);
		});
		it("update_rule retains the old text and rejects an outdated revision", async () => {
			const f = await fixture();
			const client = f.client();
			const rule = await client.create({ scope, text: "Keep reports short." });
			const updated = await client.update({
				ruleId: rule.id,
				expectedRevision: rule.revision,
				text: "Include evidence in reports.",
			});
			expect(updated.history.map((r) => r.text)).toEqual([
				rule.text,
				updated.text,
			]);
			await expect(
				client.update({
					ruleId: rule.id,
					expectedRevision: 1,
					text: "A stale edit.",
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(await client.get({ ruleId: rule.id })).toEqual(updated);
			expect((await f.delivered()).find((l) => l.id === rule.id)?.text).toBe(
				updated.text,
			);
		});
		it("retire_rule removes delivery but keeps a mining guard until restored", async () => {
			const f = await fixture();
			const client = f.client();
			const rule = await client.create({
				scope,
				text: "Keep source evidence.",
			});
			const retired = await client.retire({
				ruleId: rule.id,
				expectedRevision: rule.revision,
			});
			expect(retired.state).toBe("retired");
			expect(await f.delivered()).toEqual([]);
			const [guard] = await listRuleMiningGuards(
				f.db,
				{ organizationId: "org-1" },
				"owner",
			);
			expect(guard?.id).toBe(rule.id);
			expect(isReplaceableLesson(guard!)).toBe(false);
			expect(
				(
					await client.restore({
						ruleId: rule.id,
						expectedRevision: retired.revision,
					})
				).state,
			).toBe("active");
			expect((await f.delivered()).map((l) => l.id)).toContain(rule.id);
		});
	});

it("shows an attributed team rule to approvers only until it is approved or retired", async () => {
	const f = await fixture();
	await f.sqlite.engine.exec(
		"UPDATE organization_members SET name = 'Casey Reed' WHERE id = 'm2'",
	);
	const owner = f.client();
	const member = f.client("member-sub");
	const rule = await member.create({
		scope: "organization",
		text: "Include the task link.",
	});
	await member.create({ scope: "personal", text: "Use my template." });
	const active = await owner.create({
		scope: "organization",
		text: "Keep the source.",
	});
	await member.update({
		ruleId: active.id,
		expectedRevision: active.revision,
		text: "Keep the source and date.",
	});
	await expect(member.listPendingApprovals({})).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	const agent = f.client("owner-sub", { externalAgentPrincipalId: "agent-1" });
	await expect(agent.listPendingApprovals({})).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	const foreign = f.client("foreign-sub", { organizationId: "org-2" });
	expect((await foreign.listPendingApprovals({})).rules).toEqual([]);
	expect((await owner.listPendingApprovals({})).rules).toEqual([
		{
			id: rule.id,
			text: rule.text,
			revision: rule.revision,
			authorName: "Casey Reed",
		},
	]);
	await owner.approve({ ruleId: rule.id, expectedRevision: rule.revision });
	expect((await owner.listPendingApprovals({})).rules).toEqual([]);

	const another = await member.create({
		scope: "organization",
		text: "Include the source date.",
	});
	await f.sqlite.engine.exec(
		"UPDATE organization_members SET name = NULL WHERE id = 'm2'",
	);
	expect((await owner.listPendingApprovals({})).rules).toMatchObject([
		{ id: another.id, authorName: "member@example.test" },
	]);
	expect(
		(await owner.list({ scope: "organization", state: "pending" })).rules,
	).toContainEqual(
		expect.objectContaining({ id: another.id, authorUserId: "member-sub" }),
	);
	await f.sqlite.engine.exec(
		"UPDATE organization_members SET role = 'admin' WHERE id = 'm2'",
	);
	expect((await member.listPendingApprovals({})).rules).toMatchObject([
		{ id: another.id, authorName: "member@example.test" },
	]);
	await member.retire({
		ruleId: another.id,
		expectedRevision: another.revision,
	});
	expect((await owner.listPendingApprovals({})).rules).toEqual([]);
});

it("approve_rule allows only a human owner/admin and gates every agent-written team revision", async () => {
	const f = await fixture();
	const owner = f.client();
	const agent = f.client("owner-sub", {
		externalAgentPrincipalId: "agent-1",
		externalAgentSessionId: "session-1",
	});
	const rule = await agent.create({
		scope: "organization",
		text: "Keep evidence with each decision.",
	});
	expect(rule.state).toBe("pending");
	expect(await f.delivered()).toEqual([]);
	await expect(
		agent.approve({ ruleId: rule.id, expectedRevision: rule.revision }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		f
			.client("member-sub")
			.approve({ ruleId: rule.id, expectedRevision: rule.revision }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const approved = await owner.approve({
		ruleId: rule.id,
		expectedRevision: rule.revision,
	});
	expect(approved.state).toBe("active");
	expect((await f.delivered()).map((l) => l.id)).toContain(rule.id);
	const changed = await agent.update({
		ruleId: rule.id,
		expectedRevision: approved.revision,
		text: "Keep evidence with every release.",
	});
	expect(changed).toMatchObject({
		state: "active",
		text: rule.text,
		proposal: { text: "Keep evidence with every release." },
	});
	expect((await f.delivered()).map((l) => l.text)).toEqual([rule.text]);
	await f.sqlite.engine.exec(
		"UPDATE organization_members SET role = 'admin' WHERE id = 'm2'",
	);
	expect(
		await f
			.client("member-sub")
			.approve({ ruleId: rule.id, expectedRevision: changed.revision }),
	).toMatchObject({
		state: "active",
		text: "Keep evidence with every release.",
		proposal: null,
	});
	expect((await f.delivered()).map((l) => l.text)).toEqual([
		"Keep evidence with every release.",
	]);
});

it("keeps approved rules in delivery order when an agent proposes new wording", async () => {
	const f = await fixture();
	const owner = f.client();
	const agent = f.client("owner-sub", {
		externalAgentPrincipalId: "agent-1",
		externalAgentSessionId: "session-1",
	});
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
		const older = await owner.create({
			scope: "organization",
			text: "Keep release notes.",
		});
		vi.setSystemTime(new Date("2026-12-01T11:00:00Z"));
		const newer = await owner.create({
			scope: "organization",
			text: "Keep meeting notes.",
		});
		const deliveredIds = async (budgetBytes?: number) =>
			(await f.delivered("member", budgetBytes)).map((rule) => rule.id);
		const singleRuleBudget = 40;
		expect(await deliveredIds()).toEqual([newer.id, older.id]);
		expect(await deliveredIds(singleRuleBudget)).toEqual([newer.id]);

		vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
		const proposed = await agent.update({
			ruleId: older.id,
			expectedRevision: older.revision,
			text: "Keep release notes with each version.",
		});
		expect(proposed.proposal?.text).toBe(
			"Keep release notes with each version.",
		);
		expect(await deliveredIds()).toEqual([newer.id, older.id]);
		expect(await deliveredIds(singleRuleBudget)).toEqual([newer.id]);

		vi.setSystemTime(new Date("2026-12-01T13:00:00Z"));
		await owner.approve({
			ruleId: older.id,
			expectedRevision: proposed.revision,
		});
		expect(await deliveredIds()).toEqual([older.id, newer.id]);
	} finally {
		vi.useRealTimers();
	}
});

it("holds back a person's own lesson for an approved or retired team rule, not for one that waits", async () => {
	const f = await fixture();
	const owner = f.client();
	const agent = f.client("owner-sub", {
		externalAgentPrincipalId: "agent-1",
		externalAgentSessionId: "session-1",
	});
	await f.db.insert(learningInteractionEvents).values({
		id: crypto.randomUUID(),
		organizationId: "org-1",
		actorType: "user",
		actorId: "member",
		clientEventId: "reply-1",
		eventKind: "answered",
		scopeKind: "personal",
		scopeId: "member",
		surface: AGENT_SESSION_IMPORT_LEARNING_SURFACE,
		occurredAt: "2026-12-01T00:00:00.000Z",
	});
	const learned = async (rule: string) => {
		const [person] = await prepareOwners(f.db, "org-1", "member");
		expect(person?.ownerUserId).toBe("member");
		return (
			lastingRules(
				[
					{
						rule,
						subject: "work",
						eventIds: ["reply-1"],
						sessions: ["s1", "s2"],
						repos: ["general"],
						newestAt: "2026-12-01T00:00:00.000Z",
						standing: true,
					},
				],
				person!.blocked,
			).length === 1
		);
	};
	const first = "Keep evidence with each decision.";
	const reworded = "Write release notes before lunch.";

	const waiting = await agent.create({ scope: "organization", text: first });
	expect(waiting.state).toBe("pending");
	expect(await learned(first)).toBe(true);
	const changed = await agent.update({
		ruleId: waiting.id,
		expectedRevision: waiting.revision,
		text: reworded,
	});
	expect(changed.state).toBe("pending");
	expect(await learned(reworded)).toBe(true);

	const approved = await owner.approve({
		ruleId: waiting.id,
		expectedRevision: changed.revision,
	});
	expect(await learned(reworded)).toBe(false);
	// The owner never decided on the wording it had while it waited.
	expect(await learned(first)).toBe(true);
	const retired = await owner.retire({
		ruleId: waiting.id,
		expectedRevision: approved.revision,
	});
	expect(retired.state).toBe("retired");
	expect(await learned(reworded)).toBe(false);
	// An agent restoring it does not undo what the owner decided.
	const restored = await agent.restore({
		ruleId: waiting.id,
		expectedRevision: retired.revision,
	});
	expect(restored.state).toBe("pending");
	expect(await learned(reworded)).toBe(false);

	const refused = await agent.create({ scope: "organization", text: first });
	await owner.retire({
		ruleId: refused.id,
		expectedRevision: refused.revision,
	});
	expect(await learned(first)).toBe(false);
});

it("names who approved a team rule, and never guesses for an older one", async () => {
	const f = await fixture();
	const owner = f.client();
	const agent = f.client("owner-sub", { ownerHostSessionId: "session-1" });
	const waiting = await agent.create({
		scope: "organization",
		text: "Keep reports short.",
	});
	expect(waiting.approval).toBeNull();
	const written = await owner.create({
		scope: "organization",
		text: "Name each source.",
	});
	const person = { actorId: "owner-sub", surface: "tedix_os" };
	expect(written.approval).toMatchObject(person);
	// What waits comes first, though it was written earlier.
	expect((await owner.list({})).rules.map((row) => row.id)).toEqual([
		waiting.id,
		written.id,
	]);
	const retired = await owner.retire({
		ruleId: written.id,
		expectedRevision: written.revision,
	});
	expect(retired.approval).toEqual(written.approval);
	const restored = await agent.restore({
		ruleId: written.id,
		expectedRevision: retired.revision,
	});
	expect(restored.approval).toBeNull();

	const setLifecycle = (value: unknown) =>
		f.sqlite.engine.exec(
			`UPDATE memory_facts SET metadata = jsonb_set(metadata::jsonb, '{memoryLifecycle}', '${JSON.stringify(value)}'::jsonb) WHERE id = '${written.id}'`,
		);
	const approved = await owner.approve({
		ruleId: written.id,
		expectedRevision: restored.revision,
	});
	await setLifecycle({
		lastReview: {
			actorId: "owner-sub",
			operation: "approve",
			at: "2026-12-01T10:00:00.000Z",
		},
	});
	expect((await owner.get({ ruleId: approved.id })).approval).toEqual({
		actorId: "owner-sub",
		at: "2026-12-01T10:00:00.000Z",
		surface: null,
	});
	await setLifecycle({ lastReview: { reviewStatus: "confirmed" } });
	expect((await owner.get({ ruleId: approved.id })).approval).toBeNull();
});

it("binds approval to the proposed text the owner read, and can drop it", async () => {
	const f = await fixture();
	const owner = f.client();
	const agent = f.client("owner-sub", { ownerHostSessionId: "session-1" });
	const rule = await owner.create({
		scope: "organization",
		text: "Keep reports short.",
	});
	const first = await agent.update({
		ruleId: rule.id,
		expectedRevision: rule.revision,
		text: "Keep every report short.",
		reason: "Clearer",
	});
	expect(
		(await owner.list({ state: "pending" })).rules.map((row) => row.id),
	).toEqual([rule.id]);
	const second = await agent.update({
		ruleId: rule.id,
		expectedRevision: first.revision,
		text: "Skip reports.",
	});
	await expect(
		owner.approve({ ruleId: rule.id, expectedRevision: first.revision }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	const kept = await owner.update({
		ruleId: rule.id,
		expectedRevision: second.revision,
		text: rule.text,
	});
	expect(kept).toMatchObject({
		state: "active",
		text: rule.text,
		proposal: null,
	});
	expect((await owner.list({ state: "pending" })).rules).toEqual([]);
	await expect(
		owner.approve({ ruleId: rule.id, expectedRevision: kept.revision }),
	).rejects.toMatchObject({ code: "CONFLICT" });
});

it("keeps a held rule out of memory search until a person confirms its new text", async () => {
	const f = await fixture();
	const id = "10000000-0000-4000-8000-000000000001";
	await f.db.insert(memoryFacts).values({
		id,
		organizationId: "org-1",
		content: "Push releases with the queue script.",
		factType: "preference",
		topicKey: "learning-feed:lesson:general:general:push",
		visibility: "org",
		memoryScope: "org",
		status: "active",
		reviewStatus: "confirmed",
		usePolicy: "can_use_as_instruction",
		metadata: {
			learningFeed: { evidenceEventIds: [], evidence: { state: "held" } },
		},
	});
	const found = async (query: string) =>
		(await lexicalRecall(f.db, { organizationId: "org-1" }, query)).map(
			(hit) => hit.factId,
		);
	expect(await found("queue script")).toEqual([]);
	const agent = f.client("owner-sub", {
		externalAgentPrincipalId: "agent-1",
	});
	const edited = await agent.update({
		ruleId: id,
		expectedRevision: 1,
		text: "Push every release with the queue script.",
	});
	expect(edited.proposal?.text).toBe(
		"Push every release with the queue script.",
	);
	expect(await found("queue script")).toEqual([]);
	await f.client().approve({ ruleId: id, expectedRevision: edited.revision });
	expect(await found("queue script")).toEqual([id]);
});

it("keeps a proposal that is overwritten or withdrawn, and not an approved one", async () => {
	const f = await fixture();
	const owner = f.client();
	const agent = f.client("owner-sub", { externalAgentPrincipalId: "agent-1" });
	const rule = await owner.create({
		scope: "organization",
		text: "Keep reports short.",
	});
	const change = (client: typeof owner, revision: number, text: string) =>
		client.update({ ruleId: rule.id, expectedRevision: revision, text });
	const first = await change(agent, rule.revision, "First proposal.");
	const second = await change(agent, first.revision, "Second proposal.");
	const withdrawn = await change(agent, second.revision, rule.text);
	expect(withdrawn.proposal).toBeNull();
	const third = await change(agent, withdrawn.revision, "Third proposal.");
	const approved = await owner.approve({
		ruleId: rule.id,
		expectedRevision: third.revision,
	});
	expect(approved.replacedProposals.map((entry) => entry.text)).toEqual([
		"First proposal.",
		"Second proposal.",
	]);
	const fourth = await change(agent, approved.revision, "Fourth proposal.");
	const retired = await owner.retire({
		ruleId: rule.id,
		expectedRevision: fourth.revision,
	});
	expect(retired.replacedProposals.at(-1)?.text).toBe("Fourth proposal.");
});

it("lets only an owner or admin bring a held rule back with its text unchanged", async () => {
	const f = await fixture();
	const id = "10000000-0000-4000-8000-000000000002";
	await f.db.insert(memoryFacts).values({
		id,
		organizationId: "org-1",
		content: "Push releases with the queue script.",
		factType: "preference",
		topicKey: "learning-feed:lesson:general:general:held",
		visibility: "org",
		memoryScope: "org",
		status: "active",
		reviewStatus: "confirmed",
		usePolicy: "can_use_as_instruction",
		metadata: {
			learningFeed: { evidenceEventIds: [], evidence: { state: "held" } },
		},
	});
	const rule = await f.client().get({ ruleId: id });
	expect(rule.held).toBe(true);
	const change = { ruleId: id, expectedRevision: rule.revision };
	await expect(
		f
			.client("owner-sub", { externalAgentPrincipalId: "agent-1" })
			.approve(change),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(await f.client().approve(change)).toMatchObject({
		held: false,
		text: rule.text,
	});
	expect((await f.delivered()).map((l) => l.id)).toContain(id);
});

it("isolates private rules and other organizations, including writes", async () => {
	const f = await fixture();
	const rule = await f
		.client()
		.create({ scope: "personal", text: "Prefer concise answers." });
	for (const client of [
		f.client("member-sub"),
		f.client("foreign-sub", { organizationId: "org-2" }),
	]) {
		expect((await client.list({})).rules).toEqual([]);
		await expect(client.get({ ruleId: rule.id })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			client.retire({ ruleId: rule.id, expectedRevision: 1 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	}
});

it("keeps the evidence of an edited mined rule for retirement and blocks alternate memory writers", async () => {
	const f = await fixture();
	const id = crypto.randomUUID();
	await f.db.insert(memoryFacts).values({
		id,
		organizationId: "org-1",
		content: "Earlier mined lesson",
		factType: "preference",
		topicKey: "learning-feed:decision:general:general:reports:user:owner",
		visibility: "private",
		reviewStatus: "confirmed",
		usePolicy: "can_use_as_instruction",
		metadata: {
			learningFeed: {
				ownerUserId: "owner",
				autoConfirmed: true,
				evidenceEventIds: ["history-1"],
				rules: [{ key: "communication.reports", text: "Old keyed text" }],
			},
		},
	});
	const updated = await f.client().update({
		ruleId: id,
		expectedRevision: 1,
		text: "Include evidence in reports.",
	});
	expect(updated.origin).toBe("mined");
	expect(updated.history[0]?.text).toBe("Earlier mined lesson");
	expect((await f.delivered()).find((l) => l.id === id)?.text).toBe(
		updated.text,
	);
	await f.client().retire({ ruleId: id, expectedRevision: updated.revision });
	const [guard] = await listRuleMiningGuards(
		f.db,
		{ organizationId: "org-1" },
		"owner",
	);
	expect(guard?.metadata?.learningFeed).toMatchObject({
		evidenceEventIds: ["history-1"],
		retired: true,
	});
	const [fact] = await f.db.select().from(memoryFacts);
	await expect(
		organizationMemoryWriter(f.context(), "memory_graph_promote").update(
			fact!,
			{ reviewStatus: "confirmed" },
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		storeOrganizationMemoryReview(
			f.db,
			fact!,
			{ reviewStatus: "confirmed" },
			{ id: "agent", kind: "external_agent", organizationId: "org-1" },
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("lets a gateway agent manage only its authenticated person's personal rules", async () => {
	const f = await fixture();
	const agent = f.client("owner-sub", {
		externalAgentPrincipalId: "agent",
		gatewayEndUserId: "owner",
	});
	const other = f.client("member-sub", {
		externalAgentPrincipalId: "other-agent",
		gatewayEndUserId: "member",
	});
	const rule = await agent.create({
		scope: "personal",
		text: "Use plain language.",
	});
	expect(rule).toMatchObject({ ownerUserId: "owner", state: "active" });
	await expect(
		other.update({
			ruleId: rule.id,
			expectedRevision: 1,
			text: "An unauthorized edit.",
		}),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	const changed = await agent.update({
		ruleId: rule.id,
		expectedRevision: rule.revision,
		text: "Use plain language in reports.",
	});
	expect(changed.state).toBe("active");
});

it("keeps team rules pending without the owner's own current sign-in", async () => {
	const f = await fixture();
	const active = await f
		.client()
		.create({ scope: "organization", text: "Keep reports short." });
	const agentCalls: Partial<BaseContext>[] = [
		{ ownerHostSessionId: "session-1" },
		{ serviceBindingPrincipal: "mcp-edge" },
		{ workspaceAgentTurnId: "turn-1" },
		{ identityIsRemembered: true },
		{
			user: {
				sub: "owner-sub",
				azp: "client-1",
			} as unknown as BaseContext["user"],
		},
	];
	for (const extra of agentCalls) {
		const agent = f.client("owner-sub", extra);
		const team = await agent.create({
			scope: "organization",
			text: "Name the source of each figure.",
		});
		expect(team.state).toBe("pending");
		await expect(
			agent.approve({ ruleId: team.id, expectedRevision: team.revision }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			agent.retire({ ruleId: team.id, expectedRevision: team.revision }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const retired = await f
			.client()
			.retire({ ruleId: team.id, expectedRevision: team.revision });
		expect(
			(
				await agent.restore({
					ruleId: team.id,
					expectedRevision: retired.revision,
				})
			).state,
		).toBe("pending");
		const personal = await agent.create({
			scope: "personal",
			text: "Prefer concise answers.",
		});
		expect(personal).toMatchObject({ ownerUserId: "owner", state: "active" });
		expect(
			(
				await agent.retire({
					ruleId: personal.id,
					expectedRevision: personal.revision,
				})
			).state,
		).toBe("retired");
	}
	const reworded = await f
		.client("owner-sub", { ownerHostSessionId: "session-1" })
		.update({
			ruleId: active.id,
			expectedRevision: active.revision,
			text: "Keep every report short.",
		});
	expect(reworded).toMatchObject({ state: "active", text: active.text });
	await expect(
		f.client("member-sub").retire({
			ruleId: active.id,
			expectedRevision: reworded.revision,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("leaves learned rules to the rule tools", async () => {
	const f = await fixture();
	const topicKey = "learning-feed:lesson:general:general:reports";
	const id = "10000000-0000-4000-8000-000000000002";
	await f.db.insert(memoryFacts).values({
		id,
		organizationId: "org-1",
		content: "Name the source of each figure.",
		factType: "preference",
		topicKey,
		visibility: "org",
		memoryScope: "org",
		status: "active",
		reviewStatus: "pending",
		usePolicy: "can_use_as_instruction",
		metadata: { learningFeed: { evidenceEventIds: ["event-1"] } },
	});
	const [fact] = await f.db.select().from(memoryFacts);
	const writer = organizationMemoryWriter(f.context(), "memory_graph_promote");
	await expect(
		storeOrganizationMemoryReview(
			f.db,
			fact!,
			{ reviewStatus: "confirmed" },
			{ id: "agent", kind: "external_agent", organizationId: "org-1" },
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		writer.update(fact!, { reviewStatus: "confirmed" }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		writer.update({ ...fact!, topicKey: "reports" }, { topicKey }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		writer.create({ ...fact!, id: crypto.randomUUID() }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const other = "10000000-0000-4000-8000-000000000003";
	await f.db
		.insert(memoryFacts)
		.values({ ...fact!, id: other, topicKey: "reports", metadata: {} });
	await expect(
		createRouterClient(
			{ review },
			{ context: f.context("owner-sub", { userRole: "owner" }) },
		).review({
			factId: other,
			topicKey,
			reviewStatus: "confirmed",
			usePolicy: "can_use_as_instruction",
		}),
	).rejects.toMatchObject({
		code: "FORBIDDEN",
		message: "Use the rule tools to review this rule",
	});
});

it("refuses to promote a waiting rule before it makes room in the domain", async () => {
	const f = await fixture();
	await f.db
		.insert(memoryDomains)
		.values({ id: "reports", organizationId: "org-1", name: "Reports" });
	const id = (n: number) =>
		`10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
	const row = {
		organizationId: "org-1",
		domainId: "reports",
		factType: "technical" as const,
		visibility: "org" as const,
		memoryScope: "org" as const,
		status: "active" as const,
	};
	await f.db.insert(memoryFacts).values([
		...Array.from({ length: 20 }, (_, n) => ({
			...row,
			id: id(n + 1),
			content: `Core memory ${n}`,
			priority: "core" as const,
			reviewStatus: "confirmed" as const,
		})),
		{
			...row,
			id: id(99),
			content: "Name the source of each figure.",
			topicKey: "learning-feed:lesson:general:general:reports",
			reviewStatus: "pending" as const,
			metadata: { learningFeed: { evidenceEventIds: ["event-1"] } },
		},
	]);
	const before = await f.db.select().from(memoryFacts).orderBy(memoryFacts.id);
	await expect(
		createRouterClient(
			{ promote },
			{ context: f.context("owner-sub", { userRole: "owner" }) },
		).promote({ factId: id(99), visibility: "org", priority: "core" }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(await f.db.select().from(memoryFacts).orderBy(memoryFacts.id)).toEqual(
		before,
	);
});

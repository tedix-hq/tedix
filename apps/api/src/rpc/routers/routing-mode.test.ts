import { createRouterClient } from "@orpc/server";
import type { DbClient } from "@tedix/db/client";
import { saveRoutingProfile } from "@tedix/db/queries/routing-mode/profiles";
import { routingDecisions } from "@tedix/db/schema-pg/tables/routing";
import {
	workAttemptOutcomes,
	workAttempts,
	workItems,
} from "@tedix/db/schema-pg/tables/work";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { routingModeRouter } from "./routing-mode";
import { resolveRoutingProfileFor } from "./routing-profile-resolver";

const member = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByCanonicalUserId: member,
	getMemberByUserId: member,
}));

let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
let db: DbClient;
const createClient = (extra: Partial<BaseContext> = {}) =>
	createRouterClient(routingModeRouter, {
		context: {
			organizationId: "org-a",
			authType: "user",
			db,
			env: { ENVIRONMENT: "test" },
			headers: new Headers(),
			url: new URL("https://api.example/rpc/routing-mode"),
			userRole: "admin",
			user: {
				sub: "person",
				dct: "org-a",
				roles: ["admin"],
				permissions: ["os:read", "settings:manage"],
			},
			...extra,
		} as BaseContext,
	});
let api: ReturnType<typeof createClient>;
// Seed rows whose parent Attempts and admissions this read test does not need.
async function unchecked(seed: () => Promise<unknown>) {
	await core.engine.exec("SET session_replication_role = replica");
	try {
		await seed();
	} finally {
		await core.engine.exec("SET session_replication_role = origin");
	}
}

beforeEach(async () => {
	member.mockReset().mockResolvedValue({ status: "active", role: "admin" });
	core = await migratedCoreFixture();
	db = core.db;
	await seedCoreOrganizations(db, "org-a", "org-b");
	api = createClient();
	const createdAt = "2026-01-01T00:00:00.000Z";
	await db.insert(workItems).values(
		[
			{ id: "work-a", orgId: "org-a", title: "Example task" },
			{ id: "work-b", orgId: "org-b", title: "Other organization" },
			{ id: "work-c", orgId: "org-a", title: "Older task" },
		].map((work) => ({ ...work, createdAt, admissionSpecRevision: "test" })),
	);
});

it("validates owner-only mode changes and limits pins to the owner's organization", async () => {
	await expect(
		api.set({ scope: "organization", mode: "economy" }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect((await api.get({})).canEdit).toBe(false);

	member.mockResolvedValue({ status: "active", role: "owner" });
	await expect(
		api.set({
			scope: "organization",
			mode: "economy",
			economySuccessFloor: 1.1,
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	await api.set({ scope: "organization", mode: "economy" });
	await expect(
		api.set({ scope: "work_item", scopeId: "work-b", mode: "quality" }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	const state = await api.set({
		scope: "work_item",
		scopeId: "work-a",
		mode: "quality",
	});
	expect(state.pins).toMatchObject([
		{ scope: "work_item", scopeId: "work-a", label: "Example task" },
	]);
	expect(await api.resolve({ workItemId: "work-a" })).toMatchObject({
		mode: "quality",
		source: "work_item",
	});

	await api.set({ scope: "work_item", scopeId: "work-a", mode: null });
	expect(await api.resolve({ workItemId: "work-a" })).toMatchObject({
		mode: "economy",
		source: "organization",
	});
});

it("pages tenant history by decision group and keeps individual Work picks", async () => {
	const firstAt = "2026-10-01T10:00:00.000Z";
	const lastAt = "2026-10-02T10:00:00.000Z";
	const common = {
		organizationId: "org-a",
		workItemId: "work-a",
		mode: "adaptive" as const,
		modeSource: "default" as const,
		status: "ok" as const,
		executor: "codex",
		model: "clef/score-v1",
		offered: ["codex"],
		latencyMs: 1,
		createdAt: firstAt,
	};
	const choices = ["first", "sample-model"].map((model) => ({
		key: model,
		tool: "codex",
		model,
		effort: null,
		attempts: 0,
		expectedCostUsd: null,
		measured: false,
	}));
	const repeated = {
		...common,
		fingerprint: "repeat",
		detail: {
			selectedModel: "sample-model",
			effort: null,
			chosenKey: "sample-model",
			afterAttemptId: null,
			scoring: { chosen: "first", fallback: null, choices, summary: "" },
			probabilities: null,
			menu: [
				{
					executor: "codex",
					routes: choices.map(({ model, effort }) => ({ model, effort })),
				},
			],
		},
		workVersion: 1,
		decider: "Clef" as const,
	};
	await db.insert(routingDecisions).values([
		{ ...common, id: "legacy" },
		{ ...repeated, id: "repeat-a", createdAt: lastAt },
		{ ...repeated, id: "repeat-b", createdAt: lastAt },
		{
			...repeated,
			id: "revision-two",
			workVersion: 2,
			detail: {
				...repeated.detail,
				chosenKey: "first",
				selectedModel: "first",
			},
		},
		{
			...repeated,
			id: "no-pick",
			status: "unavailable",
			executor: null,
			fingerprint: null,
			detail: { ...repeated.detail, chosenKey: null, selectedModel: null },
		},
		{
			...common,
			id: "jev",
			model: "typesafe/jev",
			status: "unavailable",
			executor: null,
		},
		{
			...common,
			id: "other-org",
			organizationId: "org-b",
			workItemId: "work-b",
		},
	]);
	// Seed a settled Attempt directly; this test exercises reads.
	await unchecked(() =>
		db.insert(workAttempts).values({
			id: "attempt",
			orgId: "org-a",
			workItemId: "work-a",
			executorType: "tedi",
			executorId: "runner",
			attemptNumber: 1,
			startedAt: lastAt,
			heartbeatAt: lastAt,
			finishedAt: lastAt,
			runtimeState: "finished",
			outcome: "succeeded",
			metadata: { routing: { decisionId: "repeat-a" } },
		}),
	);
	const grouped = await api.history({ limit: 1 });
	// The Attempt linked to the older repeat stays on the grouped row.
	expect(grouped.data).toMatchObject([
		{
			id: "repeat-b",
			repeatCount: 2,
			detail: { selectedRank: 1, chosenKey: "sample-model" },
			attempts: [{ id: "attempt", outcome: "succeeded" }],
		},
	]);
	expect(grouped.nextCursor).not.toBeNull();
	const older = await api.history({ cursor: grouped.nextCursor! });
	expect(older.data).toMatchObject([
		{ id: "revision-two", detail: { selectedRank: 0 } },
		{ id: "no-pick", detail: { selectedRank: null } },
		{ id: "legacy", detail: null },
		{ id: "jev", detail: null },
	]);
	const raw = await api.history({ workItemId: "work-a", limit: 2 });
	expect(raw.data).toMatchObject([
		{ id: "repeat-b", attempts: [] },
		{ id: "repeat-a", attempts: [{ id: "attempt" }] },
	]);
	expect(await api.history({ decider: "Jev" })).toMatchObject({
		data: [{ id: "jev", decider: "Jev", detail: null }],
	});
	await expect(api.history({ workItemId: "work-b" })).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});

it("shows allowance, balances and route costs in routing history only with billing access", async () => {
	const at = "2026-10-01T10:00:00.000Z";
	// Synthetic figures.
	const choice = {
		tool: "t3",
		effort: null,
		attempts: 4,
		measured: true,
		expectedSuccess: 0.8,
		expectedCostUsd: 7.19,
		expectedCostPerLandedUsd: 7.19,
	};
	const reason =
		"Allowance pacing chose codex plan (Weekly within pace: 41.7% used). About $7.19 per run.";
	await db.insert(routingDecisions).values({
		id: "priced",
		organizationId: "org-a",
		workItemId: "work-a",
		mode: "adaptive",
		modeSource: "default",
		status: "ok",
		executor: "t3",
		model: "tedix/measured-v1",
		offered: ["t3"],
		latencyMs: 1,
		createdAt: at,
		workVersion: 1,
		decider: "Clef",
		reason,
		detail: {
			selectedModel: "plan",
			effort: null,
			chosenKey: "plan",
			afterAttemptId: null,
			scoring: {
				chosen: "plan",
				fallback: null,
				summary: reason,
				choices: [
					{
						...choice,
						key: "plan",
						model: "plan",
						costBasis: "subscription_share",
						allowance: { state: "within_pace", summary: "41.7% used" },
					},
					{
						...choice,
						key: "credits",
						model: "credits",
						costBasis: "metered_rate",
						creditPool: {
							id: "pool",
							name: "Example credits",
							asOf: at,
							expiresAt: "2027-10-01T10:00:00.000Z",
							originalUsd: 1000,
							remainingUsd: 612.44,
							windowSpentUsd: null,
							windowElapsed: null,
							constraint: "available",
						},
					},
				],
			},
			probabilities: null,
			menu: [
				{
					executor: "t3",
					routes: ["plan", "credits"].map((model) => ({ model, effort: null })),
				},
			],
		},
	});
	const read = async (extra: Partial<BaseContext>) => {
		const caller = createClient(extra);
		return JSON.stringify([
			await caller.history({ workItemId: "work-a", explain: true }),
			await caller.get({}),
		]);
	};
	const owner = await read({ userRole: "owner" });
	const chat = await read({
		userRole: "owner",
		workspaceAgentTurnId: "turn-1",
	});
	const member = await read({
		userRole: "member",
		userPermissionOverrides: ["settings:manage"],
	});
	const [history] = JSON.parse(owner);
	expect(history.data[0].reason).not.toMatch(/41\.7|7\.19/);
	expect(history.data[0].detail.scoring.choices).toMatchObject([
		{ expectedCostUsd: 7.19, allowance: { summary: "41.7% used" } },
		{ expectedCostUsd: 7.19, creditPool: { remainingUsd: 612.44 } },
	]);
	for (const answer of [chat, member]) {
		expect(answer).toContain("Allowance pacing chose codex plan");
		expect(answer).toContain('"expectedSuccess":0.8');
		expect(answer).not.toMatch(/41\.7|7\.19|612\.44|within_pace/);
	}
});

it("layers the default route and route preferences and reads older profiles", async () => {
	const codex = { tool: "codex", model: null, effort: null };
	await expect(
		api.setProfile({
			scope: "organization",
			patch: { defaultRoute: codex },
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });

	member.mockResolvedValue({ status: "active", role: "owner" });
	await api.setProfile({
		scope: "organization",
		patch: { defaultRoute: codex },
	});
	expect((await api.getProfile({})).effective.defaultRoute).toEqual(codex);
	// A project profile saved before bars and values were removed.
	await saveRoutingProfile(
		db,
		"org-a",
		{ scope: "project", scopeId: "project-a" },
		{
			successBars: { adaptive: { routine: 0.75 } },
			routes: [{ ...codex, enabled: false }],
		} as never,
		"2026-12-01T10:00:00.000Z",
	);
	const claude = { tool: "claude-code", model: "opus", effort: "high" };
	await api.setProfile({
		scope: "owner",
		scopeId: "person",
		patch: { defaultRoute: claude, routes: [{ ...codex, enabled: true }] },
	});
	expect(
		await resolveRoutingProfileFor(db, "org-a", "project-a", "person"),
	).toEqual({
		profile: { defaultRoute: claude, routes: [{ ...codex, enabled: true }] },
		organizationProfile: { defaultRoute: codex, routes: [] },
	});
	expect(
		(await resolveRoutingProfileFor(db, "org-a", "project-a", null)).profile,
	).toEqual({ defaultRoute: codex, routes: [{ ...codex, enabled: false }] });

	await api.setProfile({
		scope: "owner",
		scopeId: "person",
		patch: null,
	});
	expect(
		(await api.getProfile({ scope: "owner", scopeId: "person" })).patch,
	).toBeNull();
	expect(
		(await resolveRoutingProfileFor(db, "org-b", "project-a", "person"))
			.profile,
	).toEqual({ defaultRoute: null, routes: [] });
});

it("reports tenant-scoped outcomes for the last 7 and 30 days", async () => {
	const now = Date.now();
	const finishedAt = (daysAgo: number) =>
		new Date(now - daysAgo * 86_400_000).toISOString();
	const row = (
		id: string,
		workItemId: string,
		daysAgo: number,
		outcome: "succeeded" | "failed" = "succeeded",
		orgId = "org-a",
	): typeof workAttemptOutcomes.$inferInsert => ({
		id,
		orgId,
		workItemId,
		attemptId: id,
		attemptNumber: 1,
		workKind: "coding",
		riskLevel: "low",
		executorType: "external_agent",
		executorId: "t3",
		tool: "codex",
		model: "gpt",
		startedAt: finishedAt(daysAgo + 0.01),
		finishedAt: finishedAt(daysAgo),
		outcome,
		costMicros: 2_000_000,
	});
	// Unchecked rows skip foreign keys, not the trigger that saves their costs.
	await core.engine.exec(
		"ALTER TABLE work_attempt_outcomes ENABLE ALWAYS TRIGGER work_attempt_outcomes_costs",
	);
	await unchecked(() =>
		db
			.insert(workAttemptOutcomes)
			.values([
				row("recent-win", "work-a", 1),
				row("recent-loss", "work-a", 2, "failed"),
				row("older-win", "work-c", 20),
				row("too-old", "work-a", 40),
				row("other-org", "work-b", 1, "succeeded", "org-b"),
			]),
	);
	const { outcomes } = await api.get({});
	expect(outcomes.windows).toMatchObject([
		{ days: 7, attempts: 2, successRate: 0.5, costPerSuccessUsd: 4 },
		{ days: 30, attempts: 3, landedItems: 2, costPerSuccessUsd: 3 },
	]);
	expect(outcomes.agents).toMatchObject([{ executor: "codex", model: "gpt" }]);
});

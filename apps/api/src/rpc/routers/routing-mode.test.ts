import type { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { routingDecisions } from "@tedix/db/schema/routing-mode";
import {
	workAttemptOutcomes,
	workAttempts,
} from "@tedix/db/schema/work-attempts";
import { workItems } from "@tedix/db/schema/work-items";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const member = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByCanonicalUserId: member,
	getMemberByUserId: member,
}));
import { saveRoutingProfile } from "@tedix/db/queries/routing-mode";
import { routingModeRouter } from "./routing-mode";
import { resolveRoutingProfileFor } from "./routing-profile-resolver";

let sqlite: DatabaseSync;
const context = () =>
	({
		organizationId: "org-a",
		authType: "user",
		db: createDbClient(createD1Facade(sqlite)),
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		url: new URL("https://api.example/rpc/routing-mode"),
		userRole: "admin",
		user: {
			sub: "person",
			dct: "org-a",
			roles: ["admin"],
			permissions: ["settings:manage"],
		},
	}) as BaseContext;
const client = () =>
	createRouterClient(routingModeRouter, { context: context() });

beforeEach(async () => {
	vi.resetAllMocks();
	sqlite = createMigratedSqlite({ foreignKeys: false });
	const at = new Date().toISOString();
	await context()
		.db.insert(workItems)
		.values([
			{
				id: "work-a",
				orgId: "org-a",
				title: "Example task",
				admissionSpecRevision: "test",
				createdAt: at,
			},
			{
				id: "work-b",
				orgId: "org-b",
				title: "Other organization",
				admissionSpecRevision: "test",
				createdAt: at,
			},
		]);
});

it("lets only an owner change the mode and pins on its own organization's Work", async () => {
	member.mockResolvedValue({ status: "active", role: "admin" });
	await expect(
		client().set({ scope: "organization", mode: "economy" }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect((await client().get({})).canEdit).toBe(false);

	member.mockResolvedValue({ status: "active", role: "owner" });
	await client().set({ scope: "organization", mode: "economy" });
	await expect(
		client().set({ scope: "work_item", scopeId: "work-b", mode: "quality" }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	const state = await client().set({
		scope: "work_item",
		scopeId: "work-a",
		mode: "quality",
	});
	expect(state.organization.mode).toBe("economy");
	expect(state.pins).toMatchObject([
		{ scope: "work_item", scopeId: "work-a", label: "Example task" },
	]);
	expect(await client().resolve({ workItemId: "work-a" })).toMatchObject({
		mode: "quality",
		source: "work_item",
	});

	await client().set({ scope: "work_item", scopeId: "work-a", mode: null });
	expect(await client().resolve({ workItemId: "work-a" })).toMatchObject({
		mode: "economy",
		source: "organization",
	});
});

it("pages through every Work pick and groups only identical decisions in one revision", async () => {
	const db = context().db;
	const firstAt = "2026-10-01T10:00:00.000Z";
	const lastAt = "2026-10-02T10:00:00.000Z";
	const common = {
		organizationId: "org-a",
		workItemId: "work-a",
		workTitle: "Example task",
		mode: "adaptive" as const,
		modeSource: "default" as const,
		status: "ok" as const,
		executor: "codex",
		model: "clef/score-v1",
		offered: ["codex"],
		latencyMs: 1,
		createdAt: firstAt,
	};
	const detail = {
		selectedModel: "sample-model",
		effort: "high",
		chosenKey: "codex.0",
		afterAttemptId: "previous",
		scoring: null,
		probabilities: { "codex.0": 0.9 },
		menu: [
			{
				executor: "codex",
				routes: [{ model: "sample-model", effort: "high" }],
			},
		],
	};
	const repeated = {
		...common,
		fingerprint: "repeat",
		detail,
		workVersion: 1,
		decider: "Clef" as const,
	};
	await db.insert(routingDecisions).values([
		{ ...common, id: "legacy" },
		{ ...repeated, id: "repeat-a", createdAt: lastAt },
		{ ...repeated, id: "repeat-b", createdAt: lastAt },
		{ ...repeated, id: "revision-two", workVersion: 2 },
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
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	await db.insert(workAttempts).values({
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
	});
	const api = client();
	const grouped = await api.history({ limit: 1 });
	// The Attempt linked to the older repeat stays on the grouped row.
	expect(grouped.data).toMatchObject([
		{
			id: "repeat-b",
			repeatCount: 2,
			attempts: [{ id: "attempt", outcome: "succeeded" }],
		},
	]);
	expect(grouped.nextCursor).not.toBeNull();
	const older = await api.history({ cursor: grouped.nextCursor! });
	expect(older.data.map((row) => row.id)).toEqual([
		"revision-two",
		"legacy",
		"jev",
	]);
	const raw = await api.history({ workItemId: "work-a" });
	expect(raw.data.map((row) => row.id)).toEqual([
		"repeat-b",
		"repeat-a",
		"revision-two",
		"legacy",
		"jev",
	]);
	expect(raw.data[1]).toMatchObject({
		repeatCount: 1,
		detail,
		attempts: [{ id: "attempt", outcome: "succeeded" }],
	});
	expect(raw.data[0]?.attempts).toEqual([]);
	expect(
		await api.history({
			workItemId: "work-a",
			decider: "Jev",
			status: "unavailable",
			since: firstAt,
			until: lastAt,
		}),
	).toMatchObject({
		data: [{ id: "jev", decider: "Jev", detail: null }],
		nextCursor: null,
	});
	expect(
		await api.history({ decider: "Clef", status: "ok", since: lastAt }),
	).toMatchObject({ data: [{ id: "repeat-b", repeatCount: 2 }] });
	await expect(api.history({ workItemId: "work-b" })).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});

it("layers the default route and route preferences and reads older profiles", async () => {
	const { db } = context();
	const codex = { tool: "codex", model: null, effort: null };
	member.mockResolvedValue({ status: "active", role: "admin" });
	await expect(
		client().setProfile({
			scope: "organization",
			patch: { defaultRoute: codex },
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });

	member.mockResolvedValue({ status: "active", role: "owner" });
	await client().setProfile({
		scope: "organization",
		patch: { defaultRoute: codex, routes: [{ ...codex, enabled: false }] },
	});
	// Agents call the read with {}; that reads the organization's profile.
	expect((await client().getProfile({})).effective.defaultRoute).toEqual(codex);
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
	await client().setProfile({
		scope: "owner",
		scopeId: "person",
		patch: { defaultRoute: claude, routes: [{ ...codex, enabled: true }] },
	});
	expect(
		await resolveRoutingProfileFor(db, "org-a", "project-a", "person"),
	).toEqual({
		profile: { defaultRoute: claude, routes: [{ ...codex, enabled: true }] },
		organizationProfile: {
			defaultRoute: codex,
			routes: [{ ...codex, enabled: false }],
		},
	});
	expect(
		(await resolveRoutingProfileFor(db, "org-a", "project-a", null)).profile,
	).toEqual({ defaultRoute: codex, routes: [{ ...codex, enabled: false }] });

	const reset = await client().setProfile({
		scope: "owner",
		scopeId: "person",
		patch: null,
	});
	expect(reset.patch).toBeNull();
	expect(reset.effective).toEqual(reset.inherited);
	expect(
		(await resolveRoutingProfileFor(db, "org-b", "project-a", "person"))
			.profile,
	).toEqual({ defaultRoute: null, routes: [] });
});

it("sums the last 7 and 30 days of settled Attempts per tool and model", async () => {
	const db = context().db;
	const day = 86_400_000;
	const finishedAt = (daysAgo: number) =>
		new Date(Date.now() - daysAgo * day).toISOString();
	const row = (
		id: string,
		workItemId: string,
		daysAgo: number,
		outcome: "succeeded" | "failed",
		extra: Partial<typeof workAttemptOutcomes.$inferInsert> = {},
	) => ({
		id,
		orgId: "org-a",
		workItemId,
		attemptId: id,
		attemptNumber: 1,
		workKind: "coding" as const,
		riskLevel: "low" as const,
		executorType: "external_agent" as const,
		executorId: "t3",
		tool: "codex",
		model: "gpt",
		startedAt: finishedAt(daysAgo + 0.01),
		finishedAt: finishedAt(daysAgo),
		outcome,
		costMicros: 2_000_000,
		...extra,
	});
	await db.insert(workItems).values(
		["work-c", "work-d"].map((id) => ({
			id,
			orgId: "org-a",
			title: id,
			admissionSpecRevision: "test",
			createdAt: finishedAt(40),
		})),
	);
	await db
		.insert(workAttemptOutcomes)
		.values([
			row("recent-win", "work-a", 1, "succeeded"),
			row("recent-loss", "work-a", 2, "failed"),
			row("older-win", "work-c", 20, "succeeded", { costMicros: 4_000_000 }),
			row("too-old", "work-d", 40, "succeeded"),
			row("other-org", "work-b", 1, "succeeded", { orgId: "org-b" }),
		]);
	const { outcomes } = await client().get({});
	expect(outcomes.windows).toEqual([
		{
			days: 7,
			attempts: 2,
			succeeded: 1,
			landedItems: 1,
			successRate: 0.5,
			costPerSuccessUsd: 4,
		},
		{
			days: 30,
			attempts: 3,
			succeeded: 2,
			landedItems: 2,
			successRate: 2 / 3,
			costPerSuccessUsd: 4,
		},
	]);
	expect(outcomes.agents).toEqual([
		{
			executor: "codex",
			model: "gpt",
			attempts: 3,
			successRate: 2 / 3,
			costPerSuccessUsd: 4,
		},
	]);
});

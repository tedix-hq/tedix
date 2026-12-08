import type { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { routingDecisions } from "@tedix/db/schema/routing-mode";
import {
	workAttempts,
	workEvents,
	workItems,
} from "@tedix/db/schema/work-items";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const member = vi.hoisted(() => vi.fn());
vi.mock("@tedix/db/queries/organization-members", () => ({
	getMemberByCanonicalUserId: member,
	getMemberByUserId: member,
}));
import { saveRoutingProfile } from "@tedix/db/queries/routing-mode";
import { resolveRoutingProfileFor, routingModeRouter } from "./routing-mode";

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

it("inherits scoped settings, learns from owner reversals and keeps the reasons on reset", async () => {
	const { db } = context();
	member.mockResolvedValue({ status: "active", role: "admin" });
	await expect(
		client().setProfile({
			scope: "organization",
			patch: { ownerQuestionUsd: 5 },
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });

	member.mockResolvedValue({ status: "active", role: "owner" });
	expect(
		(await client().getProfile({ scope: "organization" })).effective.successBars
			.adaptive,
	).toEqual({ routine: 0.7, important: 0.85, critical: 0.9 });
	await client().setProfile({
		scope: "organization",
		patch: { ownerQuestionUsd: 5 },
	});
	await saveRoutingProfile(
		db,
		"org-a",
		{ scope: "project", scopeId: "project-a" },
		{
			successBars: { adaptive: { routine: 0.75 } },
			ownerQuestionUsd: 8,
		},
		"2026-12-01T10:00:00.000Z",
	);
	await client().setProfile({
		scope: "owner",
		scopeId: "person",
		patch: {
			successValuesUsd: { routine: 10 },
			riskImportance: { medium: "important" },
		},
	});
	sqlite
		.prepare(
			"UPDATE work_items SET accountable_owner_type = 'user', accountable_owner_id = 'person' WHERE id = 'work-a'",
		)
		.run();

	await client().set({
		scope: "work_item",
		scopeId: "work-a",
		mode: "quality",
	});
	await client().set({
		scope: "work_item",
		scopeId: "work-a",
		mode: "quality",
	});
	const assignment = {
		previousExecutor: { id: "codex" },
		executor: { id: "claude-code" },
	};
	const at = new Date(Date.now() + 1_000).toISOString();
	await db.insert(workEvents).values([
		{
			id: "auto",
			orgId: "org-a",
			workItemId: "work-a",
			eventType: "work.assigned",
			actorType: "system",
			actorId: "lane-dispatch",
			payload: assignment,
			occurredAt: at,
		},
		{
			id: "reassign",
			orgId: "org-a",
			workItemId: "work-a",
			eventType: "work.assigned",
			actorType: "user",
			actorId: "person",
			payload: assignment,
			occurredAt: at,
		},
		{
			id: "reject",
			orgId: "org-a",
			workItemId: "work-a",
			eventType: "attempt.settled",
			actorType: "user",
			actorId: "person",
			payload: { outcome: "rejected", summary: "Acceptance criterion missed" },
			occurredAt: at,
		},
	]);

	const learned = await resolveRoutingProfileFor(
		db,
		"org-a",
		0.8,
		"project-a",
		"person",
	);
	expect(learned.successBars.adaptive.routine).toBeCloseTo(0.78);
	expect(learned.successValuesUsd.routine).toBe(11.5);
	expect(learned.ownerQuestionUsd).toBe(8);
	expect(learned.riskImportance.medium).toBe("important");
	const owner = await client().getProfile({
		scope: "owner",
		scopeId: "person",
	});
	expect(owner.feedback.map(({ reason }) => reason)).toEqual([
		"Owner rejected the result: Acceptance criterion missed",
		"Owner changed the assigned executor from codex to claude-code",
		"Owner changed the Work routing mode from adaptive to quality",
	]);
	await saveRoutingProfile(
		db,
		"org-a",
		{ scope: "owner", scopeId: "person" },
		null,
		new Date(Date.now() + 2_000).toISOString(),
	);
	const reset = await client().getProfile({
		scope: "owner",
		scopeId: "person",
	});
	expect(reset.patch).toBeNull();
	expect(reset.feedback).toHaveLength(3);
	expect(reset.effective).toEqual(reset.inherited);
	expect(
		(await resolveRoutingProfileFor(db, "org-b", 0.8, "project-a", "person"))
			.ownerQuestionUsd,
	).toBe(0);
});

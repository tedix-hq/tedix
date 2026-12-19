import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tedix/db/queries/memory-graph/facts", () => ({
	getFactById: vi.fn(),
}));

vi.mock("../services/organization-storage-write", () => ({
	organizationStorageWrite: (
		_organizationId: string,
		_source: string,
		write: () => Promise<unknown>,
	) => write(),
}));

import type { WorkflowStep } from "cloudflare:workers";
import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { memoryFacts } from "@tedix/db/schema/memory-facts";
import { platformCronCheckpoints } from "@tedix/db/schema/platform-cron-executions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { getFactById } from "@tedix/db/queries/memory-graph/facts";
import {
	recordUnchangedReflection,
	startCompactionReflection,
} from "../services/compaction-reflection";

import { reflectionAutoLinkScope } from "./memory-reflection-graph-linking";
import { lessonDistillationInstanceId } from "./memory-reflection-lessons";
import { reconcileReflectedMemory } from "./memory-reflection-projection";
import { MemoryReflectionWorkflow } from "./memory-reflection-workflow";

it("skips ownerless incremental reflection without starting any steps", async () => {
	const workflow = new MemoryReflectionWorkflow(
		{} as ExecutionContext,
		{
			DB: {} as D1Database,
		} as CloudflareEnv,
	);
	const step = {
		do: vi.fn(() => {
			throw new Error("Unexpected reflection step");
		}),
	};

	const result = await workflow.run(
		{
			instanceId: "lessons-inc-org-1",
			timestamp: new Date(),
			payload: { organizationId: "org-1", scope: "lessons-incremental" },
		},
		step as unknown as WorkflowStep,
	);

	expect(step.do).not.toHaveBeenCalled();
	expect(result).toEqual({ status: "skipped", reason: "missing_owner" });
});

it("derives distinct, stable lesson IDs for maximum-length reflection IDs", async () => {
	const prefix = "reflect-compaction-".padEnd(99, "a");
	const parentId = `${prefix}1`;
	const otherParentId = `${prefix}2`;
	const childId = await lessonDistillationInstanceId(parentId);

	expect(childId).toMatch(/^[a-zA-Z0-9_-]{1,100}$/);
	expect(childId).not.toBe(parentId);
	expect(childId).not.toBe(await lessonDistillationInstanceId(otherParentId));
	expect(childId).toBe(await lessonDistillationInstanceId(parentId));
	expect(await lessonDistillationInstanceId("reflection-org-1")).toBe(
		"reflection-org-1-lessons",
	);
});

it("backs off distinct compaction cuts only while the reviewed window is unchanged", async () => {
	using sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(schemaDdl(memoryFacts, platformCronCheckpoints));
	const db = createDbClient(createD1Facade(sqlite));
	const workflow = {
		create: vi.fn(async ({ id }: { id: string }) => ({ id })),
	};
	const scope = { organizationId: "org", tediId: "tedi" };
	const dispatch = (eventId: string) =>
		startCompactionReflection({ ...scope, eventId, db, workflow });
	const fact = {
		...scope,
		content: "review me",
		factType: "technical" as const,
	};
	await db.insert(memoryFacts).values({ ...fact, id: "a" });
	const record = (startedAt: Date) =>
		recordUnchangedReflection(
			db,
			scope.organizationId,
			scope.tediId,
			startedAt,
			[{ id: "a" }],
		);

	await record(new Date(0));
	expect((await dispatch("cut-1")).status).toBe("started");
	await record(new Date());
	expect(await dispatch("cut-2")).toEqual({
		status: "skipped",
		reason: "unchanged_facts",
	});
	expect(workflow.create).toHaveBeenCalledTimes(1);
	await db.insert(memoryFacts).values({ ...fact, id: "b" });
	expect((await dispatch("cut-3")).status).toBe("started");
	expect(workflow.create).toHaveBeenCalledTimes(2);
});

describe("reflection memory reconciliation", () => {
	const fact = (id: string, overrides: Record<string, unknown> = {}) => ({
		id,
		organizationId: "org-1",
		tediId: null,
		memoryScope: "org",
		usePolicy: "can_use_as_evidence",
		reviewStatus: "pending",
		archivedAt: null,
		validTo: null,
		content: `Current ${id}`,
		summary: null,
		factType: "technical",
		confidence: 0.7,
		...overrides,
	});
	const step = {
		do: async (_name: string, _config: unknown, run: () => Promise<unknown>) =>
			run(),
	} as unknown as WorkflowStep;

	it("uses fresh lifecycle gates and skips missing or foreign facts", async () => {
		const rows = new Map([
			["archived", fact("archived", { archivedAt: "2026-09-14T00:00:00Z" })],
			["restricted", fact("restricted", { reviewStatus: "restricted" })],
			[
				"withheld",
				fact("withheld", { usePolicy: "do_not_inject_automatically" }),
			],
			["foreign", fact("foreign", { organizationId: "org-2" })],
		]);
		vi.mocked(getFactById).mockImplementation(
			async (_db, _scope, id) => rows.get(id) as never,
		);
		const remember = vi.fn();
		const deleteSession = vi.fn(async (_sessionId: string) => {});
		const getProfile = vi.fn(async (_name: string) => ({
			remember,
			deleteSession,
		}));
		await reconcileReflectedMemory({
			step,
			db: {} as never,
			binding: { getProfile } as never,
			organizationId: "org-1",
			factIds: ["archived", "restricted", "withheld", "foreign", "missing"],
		});
		expect(remember).not.toHaveBeenCalled();
		expect(deleteSession.mock.calls).toEqual([
			["fact:archived"],
			["fact:restricted"],
			["fact:withheld"],
		]);
		expect(getProfile).toHaveBeenCalledTimes(3);
		expect(getProfile.mock.calls.every(([name]) => name === "org-org-1")).toBe(
			true,
		);
	});
});

describe("reflection graph selection", () => {
	it("preserves org and tedi scope and never expands the selected set", () => {
		const facts = Array.from({ length: 100 }, (_, i) => ({ id: `f${i}` }));
		const scope = reflectionAutoLinkScope("org", "tedi", facts);
		expect(scope).toMatchObject({ organizationId: "org", tediId: "tedi" });
		expect(scope.factIds).toEqual(facts.slice(0, 80).map((f) => f.id));
		expect(reflectionAutoLinkScope("org", undefined, []).factIds).toEqual([]);
	});
});

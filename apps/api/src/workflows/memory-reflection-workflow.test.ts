import { withCoreStore } from "@tedix/db/core-store/scope";
import { memoryFacts } from "@tedix/db/schema-pg/tables/memory";
import { describe, expect, it, vi } from "vite-plus/test";

import type { WorkflowStep } from "cloudflare:workers";
import { migratedCoreFixture } from "../../test/core-postgres";
import {
	recordUnchangedReflection,
	startCompactionReflection,
} from "../services/compaction-reflection";

import { reflectionAutoLinkScope } from "./memory-reflection-graph-linking";
import { lessonDistillationInstanceId } from "./memory-reflection-lessons";
import { MemoryReflectionWorkflow } from "./memory-reflection-workflow";

it("skips ownerless incremental reflection without starting any steps", async () => {
	const env = {
		CORE_DATABASE_URL: "postgres://unused/tedix",
	} as unknown as CloudflareEnv;
	const workflow = new MemoryReflectionWorkflow({} as ExecutionContext, env);
	const step = {
		do: vi.fn(() => {
			throw new Error("Unexpected reflection step");
		}),
	};

	const result = await withCoreStore(env, () =>
		workflow.run(
			{
				instanceId: "lessons-inc-org-1",
				timestamp: new Date(),
				payload: { organizationId: "org-1", scope: "lessons-incremental" },
			},
			step as unknown as WorkflowStep,
		),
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
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi', 'org', 'Example', 'example');
	`);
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

describe("reflection graph selection", () => {
	it("preserves org and tedi scope and never expands the selected set", () => {
		const facts = Array.from({ length: 100 }, (_, i) => ({ id: `f${i}` }));
		const scope = reflectionAutoLinkScope("org", "tedi", facts);
		expect(scope).toMatchObject({ organizationId: "org", tediId: "tedi" });
		expect(scope.factIds).toEqual(facts.slice(0, 80).map((f) => f.id));
		expect(reflectionAutoLinkScope("org", undefined, []).factIds).toEqual([]);
	});
});

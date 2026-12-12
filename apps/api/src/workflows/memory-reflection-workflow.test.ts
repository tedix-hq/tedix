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
import { getFactById } from "@tedix/db/queries/memory-graph/facts";

import {
	lessonDistillationInstanceId,
	reconcileReflectedMemory,
	reflectionAutoLinkScope,
} from "./memory-reflection-workflow";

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

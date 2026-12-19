import type { DbClient } from "@tedix/db/client";
import { FactChangeBudgetExceeded } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tedix/db/queries/memory-graph/agent-lesson-evidence", () => ({
	decisionLessonEvidence: vi.fn(async () => ({})),
}));
vi.mock("@tedix/db/queries/memory-graph/domains", () => ({
	getOrCreateDomain: vi.fn(async () => ({ id: "domain-ops" })),
}));
vi.mock("@tedix/db/queries/memory-graph/edges", () => ({
	createEdge: vi.fn(async () => ({})),
}));
vi.mock("@tedix/db/queries/memory-graph/fact-lifecycle", () => ({
	invalidateFact: vi.fn(async () => undefined),
}));
vi.mock("@tedix/db/queries/memory-graph/facts", () => ({
	createFact: vi.fn(async () => ({})),
	updateFact: vi.fn(async () => undefined),
}));
vi.mock("./organization-memory-binding", () => ({
	backgroundOrganizationMemoryRecorder: vi.fn(() => undefined),
}));
vi.mock("./lesson-plan", async (importActual) => ({
	...(await importActual<typeof import("./lesson-plan")>()),
	ownerLessons: vi.fn(),
}));

import { invalidateFact } from "@tedix/db/queries/memory-graph/fact-lifecycle";
import { createFact, updateFact } from "@tedix/db/queries/memory-graph/facts";
import { ownerLessons, type PlannedLesson } from "./lesson-plan";
import { writeOwnerLessons } from "./lesson-write";

function lesson(topicKey: string, rule: string): PlannedLesson {
	return {
		topicKey,
		scope: { repo: "acme", harness: "claude-code", topic: topicKey },
		standing: false,
		content: rule,
		rules: [
			{
				rule,
				subject: "git",
				eventIds: ["e1"],
				sessions: ["s1"],
				repos: ["acme"],
				newestAt: "2026-10-01T00:00:00.000Z",
				standing: false,
			},
		],
	};
}

function oldRow(id: string, topicKey: string) {
	return {
		id,
		topicKey,
		content: `old ${topicKey}`,
		reviewStatus: "confirmed",
		metadata: { learningFeed: { autoConfirmed: true } },
	};
}

describe("writeOwnerLessons", () => {
	it("keeps a topic's old lesson when the fact change budget skips its replacement", async () => {
		vi.mocked(ownerLessons).mockResolvedValue([
			oldRow("old-deploy", "deploy"),
			oldRow("old-release", "release"),
		] as never);
		vi.mocked(createFact)
			.mockResolvedValueOnce({} as never)
			.mockRejectedValueOnce(new FactChangeBudgetExceeded("org-1"));

		const result = await writeOwnerLessons({} as DbClient, {
			orgId: "org-1",
			ownerUserId: "user-1",
			lessons: [
				lesson("deploy", "Deploy on Mondays"),
				lesson("release", "Tag releases from main"),
			],
			signature: { version: 1, events: 2, newestAt: "x", settled: 0 },
			complete: true,
		});

		expect(result).toEqual({ written: 1, kept: 0, superseded: 1 });
		const invalidated = vi.mocked(invalidateFact).mock.calls.map((c) => c[2]);
		expect(invalidated).toEqual(["old-deploy"]);
		const updated = vi.mocked(updateFact).mock.calls.map((c) => c[2]);
		expect(updated).not.toContain("old-release");
	});
});

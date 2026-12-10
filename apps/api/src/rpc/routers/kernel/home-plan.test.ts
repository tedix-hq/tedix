import type {
	HomePlan,
	HomePlanAssignment,
} from "@tedix/api-contract/schemas/kernel-runtime";
import type { kernelRuntimeRuns } from "@tedix/db/schema";
import { describe, expect, it } from "vite-plus/test";
import {
	approvedHomePlanStatus,
	readOptionalHomePlanFromRun,
} from "./home-plan";

type RunRow = typeof kernelRuntimeRuns.$inferSelect;

function makeAssignment(
	overrides: Partial<HomePlanAssignment> = {},
): HomePlanAssignment {
	return {
		id: "assignment-1",
		ownerTediId: "tedi-cto",
		ownerLabel: "CTO",
		routeKind: "agent",
		objective: "ship the thing",
		expectedEvidence: [],
		risk: "low",
		confidence: 0.9,
		requiresApproval: true,
		required: true,
		status: "proposed",
		...overrides,
	};
}

function makePlan(overrides: Partial<HomePlan> = {}): HomePlan {
	return {
		id: "plan-1",
		status: "proposed",
		summary: "a plan",
		source: "kernelRuntime.plan.v0",
		createdAt: "2026-07-01T00:00:00.000Z",
		assignments: [],
		attentionRoutes: [],
		dependencies: [],
		...overrides,
	};
}

function makeRunRow(overrides: Partial<RunRow> = {}): RunRow {
	const now = "2026-07-01T00:00:00.000Z";
	return {
		id: "run-1",
		organizationId: "org-1",
		conversationId: "home:main",
		status: "running",
		startedAt: now,
		updatedAt: now,
		createdAt: now,
		metadata: {},
		runtimeMetadata: {},
		...overrides,
	} as unknown as RunRow;
}

describe("approvedHomePlanStatus", () => {
	it("returns failed when any assignment failed (wins over everything)", () => {
		expect(
			approvedHomePlanStatus(
				makePlan({
					assignments: [
						makeAssignment({ status: "failed" }),
						makeAssignment({ status: "completed" }),
					],
				}),
			),
		).toBe("failed");
	});

	it("allows optional branch failures once every branch is terminal", () => {
		expect(
			approvedHomePlanStatus(
				makePlan({
					assignments: [
						makeAssignment({ status: "completed", required: true }),
						makeAssignment({ status: "failed", required: false }),
					],
				}),
			),
		).toBe("completed");
	});

	it("fails when a required branch is canceled", () => {
		expect(
			approvedHomePlanStatus(
				makePlan({
					assignments: [makeAssignment({ status: "canceled", required: true })],
				}),
			),
		).toBe("failed");
	});

	it("waits for active sibling branches before settling a required failure", () => {
		expect(
			approvedHomePlanStatus(
				makePlan({
					assignments: [
						makeAssignment({ status: "failed", required: true }),
						makeAssignment({ status: "running", required: true }),
					],
				}),
			),
		).toBe("dispatching");
	});

	it("returns completed only when every assignment completed", () => {
		expect(
			approvedHomePlanStatus(
				makePlan({
					assignments: [
						makeAssignment({ status: "completed" }),
						makeAssignment({ status: "completed" }),
					],
				}),
			),
		).toBe("completed");
	});
});

describe("readOptionalHomePlanFromRun", () => {
	it("rejects a persisted Home plan without explicit dependencies", () => {
		const { dependencies: _dependencies, ...incompletePlan } = makePlan();
		expect(
			readOptionalHomePlanFromRun(
				makeRunRow({ metadata: { homePlan: incompletePlan } }),
			),
		).toBeNull();
	});

	it("rejects a persisted homePlan with the unsupported isolate route kind", () => {
		const plan = {
			...makePlan(),
			assignments: [{ ...makeAssignment(), routeKind: "isolate" }],
		};
		const parsed = readOptionalHomePlanFromRun(
			makeRunRow({ metadata: { homePlan: plan } }),
		);
		expect(parsed).toBeNull();
	});

	it("rejects assignments without required", () => {
		const assignment = makeAssignment();
		const { required: _required, ...historicalAssignment } = assignment;
		const parsed = readOptionalHomePlanFromRun(
			makeRunRow({
				metadata: {
					homePlan: makePlan({
						assignments: [historicalAssignment as HomePlanAssignment],
					}),
				},
			}),
		);
		expect(parsed).toBeNull();
	});
});

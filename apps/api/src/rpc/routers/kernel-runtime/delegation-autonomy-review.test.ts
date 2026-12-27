import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	dispatch: vi.fn(),
	wordingIsHighRisk: vi.fn(() => false),
}));
vi.mock("../kernel/tedi-capabilities", () => ({
	getTediCapabilityCards: async () => [],
}));
vi.mock("../kernel/tedi-delegation-policy", async (original) => ({
	...(await original<typeof import("../kernel/tedi-delegation-policy")>()),
	readOrgDispatchPolicyLayer: mocks.policy,
}));
vi.mock("../kernel/delegation-work-order", () => ({
	buildDelegationWorkOrder: () => ({
		executionRequirement: {},
		capabilityPlan: {},
	}),
}));
vi.mock("../kernel/delegation-dispatch", () => ({
	decideDelegationDispatch: mocks.dispatch,
}));
vi.mock("../kernel/delegation-approval-routing", () => ({
	homeDelegationWordingIsHighRisk: mocks.wordingIsHighRisk,
}));
vi.mock("@tedix/db/queries/kernel-run-reads", () => ({
	countActiveDelegatedRunsByTedi: async () => new Map(),
}));
vi.mock("./delegation-autonomy-workstation-policy", () => ({
	reviewWorkstationDelegationAutonomy: async () => null,
}));
vi.mock("./delegation-work-order", () => ({
	approvalHeldDelegation: () => false,
	kernelDelegationRecommendationFromRun: (run: KernelRuntimeRun) => ({
		metadata: run.metadata,
		delegation: {},
		targetTediId: "worker",
		workOrder: { sourceContent: run.metadata?.sourceContent },
	}),
}));

import { reviewDelegationAutonomy } from "./delegation-autonomy-review";

describe("execution blockers under autonomy", () => {
	beforeEach(() => {
		mocks.policy.mockResolvedValue({
			autonomy: { version: 1, maxRisk: "medium" },
		});
		mocks.dispatch.mockReturnValue({
			canAutoDispatch: false,
			mode: "blocked",
			reason: "capability gap",
		});
	});
	const context = { db: {}, env: { ENVIRONMENT: "test" } } as BaseContext;
	function run(
		sourceContent: string,
		risk = "medium",
		effortClass: string | null = "single_read",
	) {
		return {
			organizationId: "org",
			metadata: {
				sourceContent,
				kernelRoute: {
					routeKind: "delegate_tedi",
					answer: null,
					rationale: "The requested task belongs to this worker.",
					risk,
					confidence: 1,
					effortClass,
					targetTediId: "worker",
					targetTediLabel: "Worker",
					targetActivityId: null,
					plannedToolIds: [],
					toolIntent: null,
					workflowHint: null,
					clarifyingQuestion: null,
					evidenceExpectation: null,
				},
			},
		} as unknown as KernelRuntimeRun;
	}
	it.each(["Draft an internal note", "Draft an email for later review"])(
		"closes the execution blocker for a non-critical task: %s",
		async (content) => {
			expect(
				await reviewDelegationAutonomy(context, run(content)),
			).toMatchObject({
				allowed: false,
				executionBlocked: true,
			});
		},
	);
	it.each([
		"Pay the invoice",
		"Email a customer",
		"Publish the article",
		"Complete OAuth consent",
		"Change member permissions",
		"Delete the records",
		"Update production provider settings",
	])(
		"keeps critical work human-gated despite missing tools: %s",
		async (content) => {
			expect(
				(await reviewDelegationAutonomy(context, run(content)))
					.executionBlocked,
			).toBe(false);
		},
	);
	it("preserves high-risk and human-corrected classes", async () => {
		expect(
			(await reviewDelegationAutonomy(context, run("Read the report", "high")))
				.executionBlocked,
		).toBe(false);
		mocks.policy.mockResolvedValueOnce({
			autonomy: {
				version: 1,
				maxRisk: "medium",
				askForClasses: ["delegation:unknown"],
			},
		});
		expect(
			(
				await reviewDelegationAutonomy(
					context,
					run("Read the report", "medium", null),
				)
			).executionBlocked,
		).toBe(false);
	});
	it.each([
		["medium", false],
		["high", true],
	])(
		"releases a request whose wording makes its Work high risk only in auto mode: maxRisk %s",
		async (maxRisk, allowed) => {
			mocks.policy.mockResolvedValueOnce({ autonomy: { version: 1, maxRisk } });
			mocks.dispatch.mockReturnValueOnce({
				canAutoDispatch: true,
				mode: "auto",
				reason: "authorized",
			});
			mocks.wordingIsHighRisk.mockReturnValueOnce(true);
			expect(
				(
					await reviewDelegationAutonomy(
						context,
						run("Draft the fictional invoice", "high"),
					)
				).allowed,
			).toBe(allowed);
			mocks.wordingIsHighRisk.mockReset().mockReturnValue(false);
		},
	);
	it("does not close a hold without an active autonomy policy", async () => {
		mocks.policy.mockResolvedValueOnce(null);
		expect(
			(await reviewDelegationAutonomy(context, run("Read the report")))
				.executionBlocked,
		).toBeUndefined();
	});
});

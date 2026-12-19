import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	eligible: true,
	status: "pending",
	actionType: "workstation.attach",
	approvalRunId: "home",
	approvalSource: "Research the paper",
	executionRequirement: undefined as unknown,
	admit: vi.fn(),
	dispatch: vi.fn(),
	fyi: vi.fn(),
	resolve: vi.fn(),
}));
vi.mock("@tedix/db/queries/kernel-run-reads", () => ({
	getKernelRuntimeRun: vi.fn(async () => ({
		id: "home",
		organizationId: "org",
		conversationId: "conversation",
		status: "requires_approval",
		metadata: {
			approvalRequestId: "approval",
			workItemId: "work",
			delegationWorkOrder: {
				kind: "workstation.attach",
				targetTediId: "tedi",
				sourceContent: "Research the paper",
				executionRequirement: mocks.executionRequirement,
			},
		},
	})),
}));
vi.mock("@tedix/db/queries/approval-reads", () => ({
	getApprovalRequestById: vi.fn(async () => ({
		orgId: "org",
		status: mocks.status,
		tediId: "tedi",
		actionType: mocks.actionType,
		payload: {
			source: "home.workstation_attach",
			homeRunId: mocks.approvalRunId,
			homeConversationId: "conversation",
			delegateToTediId: "tedi",
			workOrder: { sourceContent: mocks.approvalSource },
		},
	})),
}));
vi.mock("@tedix/db/queries/approvals/resolve", () => ({
	resolveApprovalRequest: mocks.resolve,
}));
vi.mock("@tedix/db/queries/work-items/delegation-autonomy", () => ({
	recordDelegationFyi: mocks.fyi,
}));
vi.mock("../kernel/delegation-work-item", () => ({
	createDelegationWorkItem: mocks.admit,
}));
vi.mock("../kernel/workstation-dispatch-identity", () => ({
	workstationDispatchIdentity: vi.fn(() => ({ runtimeRunId: "child" })),
}));
vi.mock("./run-reads-streams", () => ({
	resolveKernelDelegateTarget: vi.fn(async () => ({
		id: "tedi",
		slug: "researcher",
	})),
}));
vi.mock("./workstation-attach", () => ({
	resolveKernelWorkstationAttachWorkOrder: mocks.dispatch,
}));
vi.mock("./delegation-autonomy-review", () => ({
	reviewDelegationAutonomy: vi.fn(async () => ({ allowed: mocks.eligible })),
}));
import { releaseWorkstationDelegationAutonomy } from "./delegation-autonomy-workstation";

describe("direct workstation policy migration", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.eligible = true;
		mocks.status = "pending";
		mocks.actionType = "workstation.attach";
		mocks.approvalRunId = "home";
		mocks.approvalSource = "Research the paper";
		mocks.executionRequirement = {
			surface: "native",
			requiredCapabilities: [],
			fallbackSurface: null,
			prohibitedSurfaces: [],
			satisfiable: true,
			reason: "research",
		};
		mocks.admit.mockResolvedValue("work");
		mocks.resolve.mockImplementation(async () => {
			if (mocks.status !== "pending") return null;
			mocks.status = "approved";
			return { id: "approval" };
		});
		mocks.dispatch.mockResolvedValue({
			run: { childRunId: "child", status: "queued" },
		});
	});
	const context = {} as BaseContext;
	const input = { organizationId: "org", runId: "home" };
	it("re-admits the exact Work, resolves as policy, dispatches once and records an FYI", async () => {
		await releaseWorkstationDelegationAutonomy(context, input);
		expect(mocks.admit.mock.calls[0][1]).toMatchObject({
			workItemId: "work",
			autonomyClass: "delegation:embodied",
			childRunId: "child",
		});
		expect(mocks.resolve.mock.calls[0][2].resolvedBy).toBe(
			"policy:delegation-autonomy.v1",
		);
		expect(mocks.dispatch.mock.calls[0][1].policyResolution).toBe(true);
		expect(mocks.fyi.mock.calls[0][1].fyi).toMatchObject({
			childRunId: "child",
			outcome: "queued",
			tediName: "researcher",
		});
		await expect(
			releaseWorkstationDelegationAutonomy(context, input),
		).rejects.toThrow("no longer pending");
		expect(mocks.dispatch).toHaveBeenCalledTimes(1);
	});
	it.each(["action", "run", "source"])(
		"refuses an approval belonging to a different request before admission: %s",
		async (mismatch) => {
			if (mismatch === "action") mocks.actionType = "home.tool_write";
			if (mismatch === "run") mocks.approvalRunId = "other";
			if (mismatch === "source") mocks.approvalSource = "Email a customer";
			await expect(
				releaseWorkstationDelegationAutonomy(context, input),
			).rejects.toThrow("does not match its stored request");
			expect(mocks.admit).not.toHaveBeenCalled();
			expect(mocks.resolve).not.toHaveBeenCalled();
			expect(mocks.dispatch).not.toHaveBeenCalled();
		},
	);
	it.each([undefined, { surface: "native" }])(
		"answers CONFLICT before admission for a malformed execution requirement: %o",
		async (executionRequirement) => {
			mocks.executionRequirement = executionRequirement;
			await expect(
				releaseWorkstationDelegationAutonomy(context, input),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message: "Direct delegation has incomplete admission evidence",
			});
			expect(mocks.admit).not.toHaveBeenCalled();
			expect(mocks.resolve).not.toHaveBeenCalled();
			expect(mocks.dispatch).not.toHaveBeenCalled();
		},
	);
	it("does not resolve critical work or work without a fresh admitted Attempt", async () => {
		mocks.eligible = false;
		await expect(
			releaseWorkstationDelegationAutonomy(context, input),
		).rejects.toThrow("policy eligible");
		expect(mocks.admit).not.toHaveBeenCalled();
		mocks.eligible = true;
		mocks.admit.mockRejectedValueOnce(new Error("admission denied"));
		await expect(
			releaseWorkstationDelegationAutonomy(context, input),
		).rejects.toThrow("admission denied");
		expect(mocks.resolve).not.toHaveBeenCalled();
		expect(mocks.dispatch).not.toHaveBeenCalled();
	});
});

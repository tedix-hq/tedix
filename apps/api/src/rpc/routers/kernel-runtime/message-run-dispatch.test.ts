import { expect, it, vi } from "vite-plus/test";
import { recordDelegationFyi } from "@tedix/db/queries/work-items/delegation-autonomy";
import type { BaseContext } from "../../context";
import type { MessageRunPreparation } from "./message-run-admission";
import { dispatchMessageWorkstation } from "./message-run-dispatch";
import { runWorkstationWorkOrderDispatch } from "./workstation-dispatch";

vi.mock("@tedix/db/queries/work-items/delegation-autonomy", () => ({
	recordDelegationFyi: vi.fn(),
}));
vi.mock("./delegation-runners", () => ({
	kernelDelegateRunner: vi.fn(),
}));
vi.mock("./workstation-dispatch", () => ({
	runWorkstationWorkOrderDispatch: vi.fn(),
}));

it("preserves the workstation dispatch result when the FYI write throws", async () => {
	const dispatchResult = { childRunId: "child", status: "queued" } as const;
	vi.mocked(runWorkstationWorkOrderDispatch).mockResolvedValueOnce(
		dispatchResult,
	);
	vi.mocked(recordDelegationFyi).mockImplementationOnce(() => {
		throw new Error("private FYI write details");
	});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

	try {
		const result = dispatchMessageWorkstation(
			{} as BaseContext,
			{ delegateToTediId: "tedi" },
			{
				scope: {
					organizationId: "org",
					conversationId: "conversation",
					runId: "home",
				},
				routing: { userMessageId: "message" },
				message: { turnContent: "Research the paper" },
				governance: {
					workstationDispatchNow: true,
					governancePolicy: { autonomy: true },
				},
				delegation: {
					delegationWorkItemId: "work",
					delegationWorkOrder: { kind: "workstation.attach" },
				},
			} as MessageRunPreparation,
			{},
		);

		await expect(result).resolves.toBe(dispatchResult);
		expect(warn.mock.calls).toEqual([
			[
				"[kernelRuntime] FYI write deferred to terminal reconciliation",
				{ exception: { type: "Error" } },
			],
		]);
	} finally {
		warn.mockRestore();
	}
});

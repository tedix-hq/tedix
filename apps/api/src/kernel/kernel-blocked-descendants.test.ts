import { expect, it, vi } from "vite-plus/test";
import {
	createKernelApprovalMirror,
	escalateKernelApprovalMirrors,
} from "@tedix/db/queries/kernel-approval-mirrors";
import { notifyApprovalEscalation } from "../lib/approval-escalation-notify";
import {
	mirrorChildApprovalBlocked,
	processBlockedDescendantAlarm,
} from "./kernel-blocked-descendants";

vi.mock("@tedix/db/queries/kernel-approval-mirrors", () => ({
	createKernelApprovalMirror: vi.fn(),
	escalateKernelApprovalMirrors: vi.fn(),
}));
vi.mock("../lib/approval-escalation-notify", () => ({
	notifyApprovalEscalation: vi.fn(),
}));

it("keeps a failed mirror claim pending and delivers once after the alarm retries", async () => {
	vi.useFakeTimers();
	vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		type Host = Parameters<typeof processBlockedDescendantAlarm>[0];
		const rows = new Map<string, unknown>();
		const db = {} as Awaited<ReturnType<Host["turnContext"]>>["db"];
		const host = {
			storage: {
				get: async (key: string) => structuredClone(rows.get(key)),
				put: async (key: string, value: unknown) => {
					rows.set(key, structuredClone(value));
				},
				delete: async (key: string) => rows.delete(key),
			},
			state: { approvalMirrors: {} },
			setState(state: Host["state"]) {
				this.state = state;
			},
			idName: "org",
			env: {},
			turnContext: async () => ({ db }),
			ensureStorageAlarm: vi.fn(),
		} as unknown as Host;
		const mirror = {
			parentConversationId: "home:main",
			childRunId: "run",
			approvalRequestId: "approval",
		};
		const escalated = [
			{ id: "home:main:run:approval", approvalRequestId: "approval" },
		];
		vi.mocked(createKernelApprovalMirror).mockRejectedValueOnce(
			new Error("Projection unavailable"),
		);
		vi.mocked(escalateKernelApprovalMirrors)
			.mockRejectedValueOnce(new Error("Claim unavailable"))
			.mockResolvedValueOnce(escalated);
		await mirrorChildApprovalBlocked(host, mirror);

		vi.setSystemTime(Date.now() + 90_000);
		await processBlockedDescendantAlarm(host);
		expect(host.state.approvalMirrors[escalated[0]!.id]?.status).toBe(
			"pending",
		);
		expect(host.ensureStorageAlarm).toHaveBeenLastCalledWith(
			Date.now() + 90_000,
		);
		expect(notifyApprovalEscalation).not.toHaveBeenCalled();

		vi.setSystemTime(Date.now() + 90_000);
		await processBlockedDescendantAlarm(host);
		await processBlockedDescendantAlarm(host);
		expect(notifyApprovalEscalation).toHaveBeenCalledExactlyOnceWith(
			host.env,
			db,
			{
				organizationId: "org",
				escalated,
				escalatedAt: new Date().toISOString(),
			},
		);
		expect(host.state.approvalMirrors[escalated[0]!.id]?.status).toBe(
			"escalated",
		);
	} finally {
		vi.restoreAllMocks();
		vi.useRealTimers();
	}
});

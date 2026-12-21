import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));

const mocks = vi.hoisted(() => ({
	audit: vi.fn(),
	createDb: vi.fn(),
	expire: vi.fn(),
	failGadget: vi.fn(),
	getApproval: vi.fn(),
	getTedi: vi.fn(),
	settleGadget: vi.fn(),
}));

vi.mock("@tedix/db/client", () => ({ createDbClient: mocks.createDb }));
vi.mock("@tedix/db/queries/approvals/expire", () => ({
	expireStaleApprovals: mocks.expire,
}));
vi.mock("@tedix/db/queries/approval-reads", () => ({
	getApprovalRequestById: mocks.getApproval,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediById: mocks.getTedi,
}));
vi.mock("@tedix/db/queries/audit/write", () => ({
	insertAuditEvent: mocks.audit,
}));
vi.mock("../services/os-gadget-approval-settlement", () => ({
	failOsGadgetApprovalDispatch: mocks.failGadget,
	settleOsGadgetApproval: mocks.settleGadget,
}));

import { ApprovalWorkflow } from "./approval-workflow";

function approval(status: string) {
	return {
		id: "approval-1",
		tediId: "tedi-1",
		orgId: "org-1",
		actionType: "os_gadget_execution",
		description: "Dispatch Gadget",
		payload: { executionId: "execution-1" },
		status,
		createdAt: "2026-08-17T00:00:00.000Z",
		expiresAt: "2026-08-20T00:00:00.000Z",
		resolvedAt: status === "pending" ? null : "2026-08-17T00:01:00.000Z",
		resolvedBy: status === "pending" ? null : "approver-1",
		resolution: null,
		workflowId: "approval-approval-1",
	};
}

function harness(onWait?: () => void, env?: Partial<CloudflareEnv>) {
	const calls: string[] = [];
	const step = {
		do: vi.fn(
			async (name: string, _options: unknown, callback: () => unknown) => {
				calls.push(name);
				return callback();
			},
		),
		waitForEvent: vi.fn(async (name: string, options: unknown) => {
			calls.push(name);
			onWait?.();
			return { payload: { status: "approved" }, options };
		}),
	};
	const workflow = new ApprovalWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	(workflow as unknown as { env: CloudflareEnv }).env = {
		DB: {},
		ENVIRONMENT: "test",
		...env,
	} as CloudflareEnv;
	return {
		calls,
		step,
		stepResult: (name: string) => {
			const index = step.do.mock.calls.findIndex(([label]) => label === name);
			return step.do.mock.results[index]?.value;
		},
		run: () =>
			workflow.run(
				{
					instanceId: "approval-approval-1",
					payload: {
						approvalRequestId: "approval-1",
						tediId: "tedi-1",
						orgId: "org-1",
						ttlHours: 1,
					},
				} as never,
				step as never,
			),
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.createDb.mockReturnValue({});
	mocks.expire.mockResolvedValue(0);
	mocks.getTedi.mockResolvedValue(null);
	mocks.audit.mockResolvedValue(undefined);
	mocks.settleGadget.mockResolvedValue({
		handled: true,
		dispatched: true,
		execution: { id: "execution-1", status: "queued" },
	});
	mocks.failGadget.mockResolvedValue(null);
});

describe("ApprovalWorkflow", () => {
	it("wakes on the resolution event and settles the linked Gadget automatically", async () => {
		let status = "pending";
		mocks.getApproval.mockImplementation(async () => approval(status));
		const { run, step } = harness(() => {
			status = "approved";
		});

		await expect(run()).resolves.toMatchObject({
			approvalRequestId: "approval-1",
			finalStatus: "approved",
		});
		expect(step.waitForEvent).toHaveBeenCalledWith("approval-resolution-0", {
			type: "approval-resolution",
			timeout: "5 minutes",
		});
		expect(mocks.settleGadget).toHaveBeenCalledOnce();
		expect(mocks.failGadget).not.toHaveBeenCalled();
	});

	it("settles rejection without waiting for a browser-side second action", async () => {
		mocks.getApproval.mockResolvedValue(approval("rejected"));
		const { run, step } = harness();

		await expect(run()).resolves.toMatchObject({ finalStatus: "rejected" });
		expect(step.waitForEvent).not.toHaveBeenCalled();
		expect(mocks.settleGadget).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ status: "rejected" }),
		);
	});

	it("labels cancellation and warns once with only the HTTP status on a 500 in production", async () => {
		mocks.getApproval.mockResolvedValue(approval("cancelled"));
		mocks.getTedi.mockResolvedValue({ slug: "test-tedi" });
		const fetch = vi.fn(async (_request: Request) => {
			return new Response("private response body", { status: 500 });
		});
		const { run, stepResult } = harness(undefined, {
			ENVIRONMENT: "production",
			TEDI_SERVICE: { fetch },
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		try {
			await expect(run()).resolves.toMatchObject({ finalStatus: "cancelled" });
			await expect(stepResult("notify-tedi")).resolves.toEqual({
				notified: false,
				status: 500,
			});
			expect(fetch).toHaveBeenCalledOnce();
			const request = fetch.mock.calls[0]![0];
			expect(request.url).toBe("https://tedi/hooks/inject");
			expect(request.method).toBe("POST");
			expect(request.headers.get("X-Tedix-Host")).toBe(
				"test-tedi.tedi.tedix.dev",
			);
			expect(request.headers.get("X-Service-Binding")).toBe("true");
			await expect(request.json()).resolves.toMatchObject({
				async: true,
				session_key: "main",
				client_request_id: "approval-notification:approval-1",
				text: 'Approval request CANCELLED: "Dispatch Gadget" (action: os_gadget_execution)',
			});
			expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
				status: 500,
			});
		} finally {
			warn.mockRestore();
		}
	});

	it("logs only safe exception topology when notification transport fails in production", async () => {
		mocks.getApproval.mockResolvedValue(approval("rejected"));
		mocks.getTedi.mockResolvedValue({ slug: "test-tedi" });
		const fetch = vi.fn().mockRejectedValue(new TypeError("private details"));
		const { run, stepResult } = harness(undefined, {
			ENVIRONMENT: "production",
			TEDI_SERVICE: { fetch },
		});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await expect(run()).resolves.toMatchObject({ finalStatus: "rejected" });
			await expect(stepResult("notify-tedi")).resolves.toMatchObject({
				notified: false,
			});
			expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
				exception: { type: "TypeError" },
			});
		} finally {
			error.mockRestore();
		}
	});

	it("terminalizes a claimed receipt when dispatch retries exhaust", async () => {
		const row = approval("approved");
		mocks.getApproval.mockResolvedValue(row);
		mocks.settleGadget.mockRejectedValue(new Error("runtime unavailable"));
		const { run } = harness();

		await expect(run()).resolves.toMatchObject({ finalStatus: "approved" });
		expect(mocks.failGadget).toHaveBeenCalledWith(
			expect.anything(),
			row,
			expect.objectContaining({ message: "runtime unavailable" }),
		);
	});
});

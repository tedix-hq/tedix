import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	hasRequest: vi.fn(),
	request: vi.fn(),
	receipts: vi.fn(),
	recordReceipt: vi.fn(),
	resolve: vi.fn(),
	settle: vi.fn(),
	signalWorkflow: vi.fn(),
	promote: vi.fn(),
}));
vi.mock("@tedix/db/queries/approval-simulations", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/approval-simulations")
	>()),
	hasApprovalProvenanceRequest: mocks.hasRequest,
	listApprovalExecutionReceiptPage: mocks.receipts,
	recordApprovalExecutionReceipt: mocks.recordReceipt,
}));
vi.mock("@tedix/db/queries/approvals/resolve", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/approvals/resolve")
	>()),
	resolveApprovalRequest: mocks.resolve,
}));
vi.mock("@tedix/db/queries/approval-reads", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/approval-reads")
	>()),
	getApprovalRequestById: mocks.request,
}));
vi.mock("./kernel/write-approval-settlement", () => ({
	settleHomeToolWriteApproval: mocks.settle,
	signalApprovalWorkflow: mocks.signalWorkflow,
}));
vi.mock(
	"../../services/provisional-outcome-promotion",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../services/provisional-outcome-promotion")
		>()),
		executeApprovedProvisionalPromotion: mocks.promote,
	}),
);
import { tediApprovalsContractRouter } from "./tedi-approvals";

const id = "10000000-0000-4000-8000-000000000001";
const scope = { organizationId: "org-1", approvalRequestId: id };
const receipt = {
	id: "receipt-1",
	...scope,
	idempotencyKey: "execute-1",
	canonicalInputHash: "sha256:input",
	recordHash: "sha256:receipt",
	baselineFenceOutcome: "matched",
	outcome: "succeeded",
	observedResult: { title: "Observed draft" },
	observedError: null,
	providerReceiptRefs: [{ provider: "tedix", ref: "draft-1" }],
	executedAt: "2026-10-02T01:00:00Z",
	createdAt: "2026-10-02T01:00:00Z",
};
function client(
	organizationId: string | undefined = "org-1",
	scopes = ["mcp:memory.admin"],
	overrides: Partial<BaseContext> = {},
) {
	return createRouterClient(tediApprovalsContractRouter, {
		context: {
			authType: "apikey",
			apiKey: { id: "key", name: "test", organizationId, scopes },
			organizationId,
			db: {},
			env: { ENVIRONMENT: "test" },
			headers: new Headers(),
			url: new URL("https://api.tedix.test/rpc/tediApprovals"),
			rateLimiter: { limit: vi.fn(async () => ({ success: true })) },
			...overrides,
		} as unknown as BaseContext,
	});
}
beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.hasRequest.mockResolvedValue(true);
	mocks.request.mockResolvedValue(undefined);
	mocks.receipts.mockResolvedValue({ records: [receipt], nextCursor: null });
});

describe("approval provenance inspection", () => {
	it("returns observed execution receipts without executing or mutating", async () => {
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response());
		const result = await client().getProvenance({ approvalRequestId: id });
		expect(mocks.hasRequest).toHaveBeenCalledWith({}, scope);
		expect(result.executionReceipts.records[0]).toEqual({
			...receipt,
			observedResult: { redacted: true },
			evidenceKind: "execution_receipt",
		});
		for (const mock of [
			mocks.recordReceipt,
			mocks.resolve,
			mocks.settle,
			mocks.promote,
		])
			expect(mock).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		fetch.mockRestore();
	});
	it("allows a human reviewer and denies a member lacking approval authority", async () => {
		const human = {
			authType: "user" as const,
			apiKey: undefined,
			user: {
				sub: "human-1",
				roles: [],
				permissions: [],
			} as BaseContext["user"],
			userRole: "owner" as const,
		};
		await expect(
			client("org-1", [], human).getProvenance({ approvalRequestId: id }),
		).resolves.toMatchObject({ approvalRequestId: id });
		mocks.hasRequest.mockClear();
		await expect(
			client("org-1", [], { ...human, userRole: "member" }).getProvenance({
				approvalRequestId: id,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.hasRequest).not.toHaveBeenCalled();
	});
	it("denies foreign or missing requests before any ledger read", async () => {
		mocks.hasRequest.mockResolvedValue(false);
		await expect(
			client().getProvenance({ approvalRequestId: id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.receipts).not.toHaveBeenCalled();
	});
	it("requires organization and approval-review machine scope", async () => {
		await expect(
			client("org-1", ["apps:read"]).getProvenance({ approvalRequestId: id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client("" as string).getProvenance({ approvalRequestId: id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.hasRequest).not.toHaveBeenCalled();
	});
	it("forwards receipt cursors and redacts failed observed errors for non-requesters", async () => {
		const error = {
			code: "STALE",
			message: "Baseline changed",
			retryable: false,
		};
		mocks.receipts.mockResolvedValue({
			records: [
				{
					...receipt,
					outcome: "failed",
					observedResult: null,
					observedError: error,
					baselineFenceOutcome: "stale",
				},
			],
			nextCursor: null,
		});
		const cursor = { timestamp: "2026-10-02T00:00:00Z", id: "receipt-0" };
		const result = await client().getProvenance({
			approvalRequestId: id,
			executionReceipts: { limit: 25, cursor },
		});
		expect(mocks.receipts).toHaveBeenCalledWith({}, scope, {
			limit: 25,
			cursor,
		});
		expect(result.executionReceipts.records[0]).toMatchObject({
			outcome: "failed",
			observedError: {
				code: "result_redacted",
				message: "Execution details are available to the requester",
			},
			observedResult: null,
		});
	});
});

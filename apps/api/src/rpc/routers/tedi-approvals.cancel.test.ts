import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

/**
 * A tedi can cancel only its own pending request. Losing to a resolve — before
 * or during the cancel — is a conflict with current state, not a bad request.
 */

const mocks = vi.hoisted(() => ({
	getApprovalRequestById: vi.fn(),
	resolveApprovalRequest: vi.fn(),
	insertAuditEvent: vi.fn(),
}));

vi.mock("@tedix/db/queries/approval-reads", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/approval-reads")
	>()),
	getApprovalRequestById: mocks.getApprovalRequestById,
}));
vi.mock("@tedix/db/queries/approvals/resolve", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/approvals/resolve")
	>()),
	resolveApprovalRequest: mocks.resolveApprovalRequest,
}));
vi.mock("@tedix/db/queries/audit/write", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/audit/write")>()),
	insertAuditEvent: mocks.insertAuditEvent,
}));
vi.mock("../../services/learning-interaction-recorder", () => ({
	recordObservedLearningInteraction: vi.fn(),
}));
vi.mock("./kernel/write-approval-settlement", () => ({
	settleHomeToolWriteApproval: vi.fn(),
	signalApprovalWorkflow: vi.fn(),
}));

import { tediApprovalsContractRouter } from "./tedi-approvals";

const APPROVAL_ID = "11111111-1111-4111-8111-111111111111";

function client() {
	return createRouterClient(tediApprovalsContractRouter, {
		context: {
			authType: "service-binding",
			db: {} as BaseContext["db"],
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			headers: new Headers({ "X-Service-Binding": "true" }),
			organizationId: "org-1",
			tediId: "tedi-1",
			url: new URL("https://api.tedix.test/rpc/tediApprovals/cancel"),
		} as BaseContext,
	});
}

function approval(status: string) {
	return { id: APPROVAL_ID, orgId: "org-1", tediId: "tedi-1", status };
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("tediApprovals.cancel", () => {
	it("returns NOT_FOUND for another organization's request", async () => {
		mocks.getApprovalRequestById.mockImplementation(async (_db, _id, orgId) =>
			orgId === "org-2"
				? { ...approval("pending"), orgId: "org-2" }
				: undefined,
		);
		await expect(client().cancel({ id: APPROVAL_ID })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.getApprovalRequestById).toHaveBeenCalledWith(
			expect.anything(),
			APPROVAL_ID,
			"org-1",
		);
		expect(mocks.resolveApprovalRequest).not.toHaveBeenCalled();
	});

	it("returns CONFLICT for a request that is no longer pending", async () => {
		mocks.getApprovalRequestById.mockResolvedValue(approval("approved"));
		await expect(client().cancel({ id: APPROVAL_ID })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.resolveApprovalRequest).not.toHaveBeenCalled();
	});

	it("returns CONFLICT when a concurrent resolve wins the update", async () => {
		mocks.getApprovalRequestById.mockResolvedValue(approval("pending"));
		mocks.resolveApprovalRequest.mockResolvedValue(undefined);
		await expect(client().cancel({ id: APPROVAL_ID })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
	});

	it("records the cancelling tedi as resolver and audit actor", async () => {
		mocks.getApprovalRequestById.mockResolvedValue(approval("pending"));
		mocks.resolveApprovalRequest.mockImplementation(
			async (_db, id, update) => ({
				...approval(update.status),
				id,
				actionType: "send_email",
				description: "Send the weekly update",
				payload: {},
				createdAt: "2026-12-16T00:00:00.000Z",
				expiresAt: "2026-12-17T00:00:00.000Z",
				resolvedAt: "2026-12-16T01:00:00.000Z",
				resolvedBy: update.resolvedBy,
				resolution: update.resolution,
				workflowId: null,
			}),
		);
		const result = await client().cancel({ id: APPROVAL_ID });
		expect(result.resolvedBy).toBe("tedi-1");
		expect(mocks.resolveApprovalRequest).toHaveBeenCalledWith(
			expect.anything(),
			APPROVAL_ID,
			expect.objectContaining({ status: "cancelled", resolvedBy: "tedi-1" }),
		);
		expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ actorId: "tedi-1", actorType: "tedi" }),
		);
	});
});

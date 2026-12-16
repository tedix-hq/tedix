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
vi.mock("@tedix/db/queries/approvals", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/approvals")>()),
	resolveApprovalRequest: mocks.resolveApprovalRequest,
}));
vi.mock("@tedix/db/queries/audit", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/audit")>()),
	insertAuditEvent: mocks.insertAuditEvent,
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
});

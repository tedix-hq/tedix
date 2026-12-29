import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

/**
 * Only the requester can withdraw a pending request. Losing to a resolve —
 * before or during it — is a conflict with current state, not a bad request.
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

function client(caller: Partial<BaseContext> = { tediId: "tedi-1" }) {
	return createRouterClient(tediApprovalsContractRouter, {
		context: {
			authType: "service-binding",
			db: {} as BaseContext["db"],
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			headers: new Headers({ "X-Service-Binding": "true" }),
			organizationId: "org-1",
			tediScopes: ["mcp:work.write"],
			...caller,
			url: new URL("https://api.tedix.test/rpc/tediApprovals/cancel"),
		} as BaseContext,
	});
}

function approval(status: string) {
	return {
		id: APPROVAL_ID,
		orgId: "org-1",
		tediId: "tedi-1",
		actionType: "send_email",
		payload: {},
		status,
	};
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

	const agentCall = {
		...approval("pending"),
		actionType: "mcp.tool_call",
		payload: {
			initiatedByUserId: "person-1",
			requestingAgent: { principalId: "agent-1", sessionId: "session-1" },
		},
	};
	const person = (sub: string) =>
		({
			authType: "user",
			headers: new Headers(),
			user: { sub },
		}) as Partial<BaseContext>;
	const agent = (principalId: string, sessionId: string) => ({
		externalAgentPrincipalId: principalId,
		externalAgentSessionId: sessionId,
	});

	it.each([
		["the person it was asked for", person("person-1"), "user:person-1"],
		[
			"the session that asked",
			agent("agent-1", "session-1"),
			"external_agent:agent-1",
		],
		["another person", person("person-2"), null],
		["another session of that agent", agent("agent-1", "session-2"), null],
		["another agent", agent("agent-2", "session-1"), null],
		["the tedi that only lists it", { tediId: "tedi-1" }, null],
	])("lets only the requester withdraw: %s", async (_name, caller, by) => {
		mocks.getApprovalRequestById.mockResolvedValue(agentCall);
		mocks.resolveApprovalRequest.mockResolvedValue(undefined);
		// Past the requester check the write is attempted and answers CONFLICT.
		await expect(
			client(caller).cancel({ id: APPROVAL_ID }),
		).rejects.toMatchObject({ code: by ? "CONFLICT" : "FORBIDDEN" });
		if (by)
			expect(mocks.resolveApprovalRequest).toHaveBeenCalledWith(
				expect.anything(),
				APPROVAL_ID,
				expect.objectContaining({ status: "cancelled", resolvedBy: by }),
			);
		else expect(mocks.resolveApprovalRequest).not.toHaveBeenCalled();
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
		expect(result.resolvedBy).toBe("tedi:tedi-1");
		expect(mocks.resolveApprovalRequest).toHaveBeenCalledWith(
			expect.anything(),
			APPROVAL_ID,
			expect.objectContaining({
				status: "cancelled",
				resolvedBy: "tedi:tedi-1",
			}),
		);
		expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ actorId: "tedi-1", actorType: "tedi" }),
		);
	});
});

import { createRouterClient } from "@orpc/server";
import { approverEditedPayload } from "../../services/approval-edits";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { canCancelOwnApproval } from "./tedi-approval-cancel";
import { tediApprovalsContractRouter } from "./tedi-approvals";
import { normalizeProvisionalOutcome } from "./tedi-provisional-outcomes";
import { resolveApprovalPrincipal } from "./tedi-approval-decision";
import { signalApprovalWorkflow } from "./kernel/write-approval-settlement";
import { isApprovedProvisionalPromotion } from "../../services/provisional-outcome-promotion";

const mocks = vi.hoisted(() => ({
	getApprovalRequestById: vi.fn(),
	resolveApprovalRequest: vi.fn(),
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

describe("tediApprovals.resolve stale requests", () => {
	const request = {
		id: "019d0000-0000-7000-8000-000000000001",
		orgId: "org-1",
		tediId: "tedi-1",
		actionType: "tool_write",
		description: "Approve a tool call",
		payload: {},
		status: "pending",
		expiresAt: "2099-01-01T00:00:00.000Z",
	};

	function resolve() {
		const client = createRouterClient(tediApprovalsContractRouter, {
			context: {
				authType: "apikey",
				apiKey: {
					id: "key",
					organizationId: request.orgId,
					scopes: ["mcp:memory.admin"],
				},
				organizationId: request.orgId,
				db: {},
				env: { ENVIRONMENT: "test" },
				headers: new Headers(),
				url: new URL("https://api.tedix.test/rpc/tediApprovals/resolve"),
				rateLimiter: { limit: vi.fn(async () => ({ success: true })) },
			} as unknown as BaseContext,
		});
		return client.resolve({ id: request.id, status: "approved" });
	}

	beforeEach(() => {
		mocks.getApprovalRequestById.mockReset().mockResolvedValue(request);
		mocks.resolveApprovalRequest.mockReset().mockResolvedValue(undefined);
	});

	it.each([
		["already approved", { status: "approved" }],
		[
			"past its expiry while still pending",
			{ expiresAt: "2000-01-01T00:00:00.000Z" },
		],
	])(
		"returns CONFLICT without updating a request that is %s",
		async (_, overrides) => {
			mocks.getApprovalRequestById.mockResolvedValue({
				...request,
				...overrides,
			});
			await expect(resolve()).rejects.toMatchObject({ code: "CONFLICT" });
			expect(mocks.resolveApprovalRequest).not.toHaveBeenCalled();
		},
	);

	it("returns CONFLICT when a concurrent decision wins the update", async () => {
		await expect(resolve()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.resolveApprovalRequest).toHaveBeenCalledOnce();
	});
});

describe("tedi approval cancellation ownership", () => {
	it("allows only the requesting tedi identity", () => {
		expect(canCancelOwnApproval("tedi-1", "tedi-1")).toBe(true);
		expect(canCancelOwnApproval("tedi-2", "tedi-1")).toBe(false);
		expect(canCancelOwnApproval(undefined, "tedi-1")).toBe(false);
	});
});

describe("provisional outcome API projection", () => {
	it("marks the record provisional without manufacturing approval authority", () => {
		const result = normalizeProvisionalOutcome({
			id: "019d0000-0000-7000-8000-000000000001",
			tediId: "019d0000-0000-7000-8000-000000000002",
			orgId: "019d0000-0000-7000-8000-000000000003",
			conversationId: "conversation-1",
			runId: "run-1",
			kind: "draft",
			title: "Draft answer",
			payload: { body: "analysis may continue" },
			createdAt: "2026-09-03T00:00:00.000Z",
			state: "provisional",
			promotionApprovalRequestId: null,
			promotedAt: null,
			promotedBy: null,
			rolledBackAt: null,
			rolledBackBy: null,
			rollbackReason: null,
		});

		expect(result.state).toBe("provisional");
		expect(result).not.toHaveProperty("status");
		expect(result).not.toHaveProperty("workflowId");
		expect(result).not.toHaveProperty("approvalRequestId");
	});
});

describe("provisional promotion authority", () => {
	const outcome = { id: "outcome-1", orgId: "org-1", tediId: "tedi-1" };
	const approval = {
		actionType: "provisional_outcome_promotion",
		orgId: "org-1",
		tediId: "tedi-1",
		status: "approved" as const,
		payload: {
			kind: "provisional_outcome_promotion_v2",
			provisionalOutcomeId: "outcome-1",
			provisionalOutcomeHash: "sha256:proposal",
		},
	};
	it("requires the approved typed request to bind the exact tenant, tedi, and outcome", () => {
		expect(
			isApprovedProvisionalPromotion(approval, outcome, "sha256:proposal"),
		).toBe(true);
		expect(
			isApprovedProvisionalPromotion(
				{ ...approval, status: "pending" },
				outcome,
				"sha256:proposal",
			),
		).toBe(false);
		expect(
			isApprovedProvisionalPromotion(
				{ ...approval, orgId: "org-2" },
				outcome,
				"sha256:proposal",
			),
		).toBe(false);
		expect(
			isApprovedProvisionalPromotion(
				{
					...approval,
					payload: { ...approval.payload, provisionalOutcomeId: "other" },
				},
				outcome,
				"sha256:proposal",
			),
		).toBe(false);
		expect(
			isApprovedProvisionalPromotion(approval, outcome, "sha256:changed"),
		).toBe(false);
	});

	it("rejects legacy promotion approvals that have no immutable outcome hash", () => {
		expect(
			isApprovedProvisionalPromotion(
				{
					...approval,
					payload: {
						kind: "provisional_outcome_promotion_v1",
						provisionalOutcomeId: outcome.id,
					},
				},
				outcome,
				"sha256:proposal",
			),
		).toBe(false);
	});
});

describe("approval workflow signaling", () => {
	it("sends the terminal D1 status to the exact stored Workflow instance", async () => {
		const sendEvent = async (event: unknown) => event;
		let resolvedId: string | undefined;
		let sent: unknown;
		const context = {
			env: {
				APPROVAL_WORKFLOW: {
					get: async (id: string) => {
						resolvedId = id;
						return {
							sendEvent: async (event: unknown) => {
								sent = await sendEvent(event);
							},
						};
					},
				},
			},
		} as unknown as BaseContext;

		await signalApprovalWorkflow(context, {
			id: "approval-1",
			tediId: "tedi-1",
			orgId: "org-1",
			actionType: "os_gadget_execution",
			description: "Dispatch Gadget",
			payload: { executionId: "execution-1" },
			status: "approved",
			createdAt: "2026-08-17T00:00:00.000Z",
			expiresAt: "2026-08-20T00:00:00.000Z",
			resolvedAt: "2026-08-17T00:01:00.000Z",
			resolvedBy: "approver-1",
			resolution: null,
			workflowId: "approval-workflow-1",
		});

		expect(resolvedId).toBe("approval-workflow-1");
		expect(sent).toEqual({
			type: "approval-resolution",
			payload: { approvalRequestId: "approval-1", status: "approved" },
		});
	});

	it("leaves a finished workflow alone when the signal cannot be delivered", async () => {
		const create = vi.fn();
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		const context = {
			env: {
				APPROVAL_WORKFLOW: {
					create,
					get: async () => ({
						sendEvent: async () => {
							throw new Error("instance.not_running");
						},
						status: async () => ({ status: "complete" }),
					}),
				},
			},
		} as unknown as BaseContext;

		await signalApprovalWorkflow(context, {
			id: "approval-1",
			tediId: "tedi-1",
			orgId: "org-1",
			actionType: "machine.home_write",
			description: "Run machine write",
			payload: {},
			status: "approved",
			createdAt: "2026-08-17T00:00:00.000Z",
			expiresAt: "2026-08-20T00:00:00.000Z",
			resolvedAt: "2026-08-17T00:01:00.000Z",
			resolvedBy: "user:owner",
			resolution: null,
			workflowId: "approval-workflow-1",
		});

		expect(create).not.toHaveBeenCalled();
		expect(consoleError).not.toHaveBeenCalled();
		consoleError.mockRestore();
	});
});

it("requires the mailbox owner in OS to decide a one-time Gmail read", () => {
	const request = {
		actionType: "connection.personal_read",
		payload: { kind: "personal_connector_read", approverUserId: "owner" },
	};
	expect(
		resolveApprovalPrincipal(
			{ authType: "user", user: { sub: "owner" } },
			request,
		),
	).toBe("user:owner");
	for (const context of [
		{ authType: "user" as const, user: { sub: "other" } },
		{
			authType: "user" as const,
			user: { sub: "owner" },
			ownerHostSessionId: "agent",
		},
		{ authType: "service-binding" as const, gatewayEndUserId: "owner" },
	])
		expect(() => resolveApprovalPrincipal(context, request)).toThrow(
			/signed-in mailbox owner/,
		);
});

describe("agent exact call approval principal", () => {
	const request = {
		payload: {
			kind: "mcp_tool_call",
			requestingAgent: { principalId: "machine" },
			approverUserId: "owner",
		},
	};
	it("accepts only the designated human's own OS decision", () => {
		expect(
			resolveApprovalPrincipal(
				{ authType: "user", user: { sub: "owner" } },
				request,
			),
		).toBe("user:owner");
		for (const context of [
			{
				authType: "external_agent",
				externalAgentPrincipalId: "machine",
				gatewayEndUserId: "owner",
			},
			{ authType: "service-binding", gatewayEndUserId: "owner" },
			{ authType: "user", user: { sub: "other" } },
			{
				authType: "user",
				user: { sub: "owner" },
				ownerHostSessionId: "agent-host",
			},
		])
			expect(() => resolveApprovalPrincipal(context, request)).toThrow(
				/designated human/,
			);
	});
});

describe("product-motion rig approval principal", () => {
	const request = {
		payload: { kind: "product_motion_rig_admission_v1" },
	};

	it("records a typed human principal", () => {
		expect(
			resolveApprovalPrincipal(
				{ authType: "user", user: { sub: "human-1" } },
				request,
			),
		).toBe("user:human-1");
	});

	it("rejects service and tedi resolvers", () => {
		expect(() =>
			resolveApprovalPrincipal({ authType: "service-binding" }, request),
		).toThrow("authenticated human approver");
		expect(() =>
			resolveApprovalPrincipal(
				{
					authType: "user",
					tediId: "tedi-1",
					user: { sub: "ambiguous" },
				},
				request,
			),
		).toThrow("authenticated human approver");
	});
});

describe("payment budget override approval principal", () => {
	const request = { payload: { kind: "payment_budget_override" } };
	it("requires a human identity for both single and manifest resolution", () => {
		expect(
			resolveApprovalPrincipal(
				{ authType: "user", user: { sub: "owner-1" } },
				request,
			),
		).toBe("user:owner-1");
		expect(() =>
			resolveApprovalPrincipal({ authType: "tedi", tediId: "tedi-1" }, request),
		).toThrow("authenticated human approver");
	});
});

describe("a tedi deciding its own approval request", () => {
	const own = {
		payload: { kind: "tool_write" },
		actionType: "tool_write",
		tediId: "tedi-1",
	};

	it("refuses the requesting tedi on every machine credential", () => {
		for (const authType of ["tedi", "service-binding", "m2m", "apikey"]) {
			expect(() =>
				resolveApprovalPrincipal({ authType, tediId: "tedi-1" }, own),
			).toThrow("cannot decide its own approval request");
		}
	});

	it("lets a person or a different tedi decide", () => {
		expect(
			resolveApprovalPrincipal(
				{ authType: "user", user: { sub: "human-1" } },
				own,
			),
		).toBe("human-1");
		expect(
			resolveApprovalPrincipal({ authType: "tedi", tediId: "T2" }, own),
		).toBe("tedi:T2");
	});

	it("keeps the embedded chat's relayed person and its own confirmations", () => {
		expect(
			resolveApprovalPrincipal(
				{
					authType: "service-binding",
					gatewayEndUserId: "6190",
					tediId: "tedi-1",
				},
				own,
			),
		).toBe("user:6190");
		expect(() =>
			resolveApprovalPrincipal(
				{ authType: "service-binding", tediId: "tedi-1" },
				{ ...own, actionType: "embedded_user_confirmation" },
			),
		).not.toThrow();
	});
});

it("records the API key actor type for gadget approvals", () => {
	expect(
		resolveApprovalPrincipal(
			{ authType: "apikey", apiKey: { id: "key-1" } as BaseContext["apiKey"] },
			{ payload: {}, actionType: "os_gadget_execution" },
		),
	).toBe("apikey:key-1");
});

describe("embedded host approval principal", () => {
	it("preserves trusted host-user provenance for ordinary approvals", () => {
		expect(
			resolveApprovalPrincipal(
				{
					authType: "service-binding",
					gatewayEndUserId: "6190",
					tediId: "tedi-1",
				},
				{ payload: { kind: "tool_write" } },
			),
		).toBe("user:6190");
	});
});

describe("approve with changes", () => {
	const existing = {
		payload: {
			kind: "home_tool_write",
			args: { folderId: "folder-1", title: "Draft" },
			editableFields: [
				{
					name: "folderId",
					label: "Folder",
					required: true,
					schema: { type: "string", minLength: 1 },
				},
				{
					name: "title",
					label: "Title",
					required: true,
					schema: { type: "string", maxLength: 20 },
				},
			],
		},
	};
	const human = { authType: "user" as const, user: { sub: "human-1" } };

	it("rewrites the stored call and returns the audited changes", () => {
		const edited = approverEditedPayload(
			human,
			existing,
			{ status: "approved", edits: { folderId: "folder-2" } },
			"human-1",
		);
		expect(edited?.changes).toEqual([
			{ field: "folderId", before: "folder-1", after: "folder-2" },
		]);
		expect(edited?.payload.args).toEqual({
			folderId: "folder-2",
			title: "Draft",
		});
		expect(edited?.payload.approverEdits).toMatchObject({
			editedBy: "human-1",
			changes: edited?.changes,
		});
	});

	it("refuses changes on rejection, from non-humans, or outside the tool schema", () => {
		expect(() =>
			approverEditedPayload(
				human,
				existing,
				{ status: "rejected", edits: { title: "New" } },
				"human-1",
			),
		).toThrow("own approval");
		expect(() =>
			approverEditedPayload(
				{ authType: "tedi", tediId: "tedi-1" },
				existing,
				{ status: "approved", edits: { title: "New" } },
				"tedi-1",
			),
		).toThrow("signed-in person");
		expect(() =>
			approverEditedPayload(
				human,
				existing,
				{ status: "approved", edits: { title: "x".repeat(21) } },
				"human-1",
			),
		).toThrow("does not match");
		expect(() =>
			approverEditedPayload(
				human,
				existing,
				{ status: "approved", edits: { appSlug: "elsewhere" } },
				"human-1",
			),
		).toThrow("cannot be changed");
	});
});

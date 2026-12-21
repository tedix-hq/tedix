import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { SensitiveDataLatch } from "@tedix/api-contract/schemas/sensitive-data-latch";
import { callToolResultText } from "./governance";
import { requireDestructiveToolApproval } from "./destructive-approval";
import {
	recordSensitiveRead,
	resetSensitiveDataLatchCaches,
} from "./sensitive-data-latch";
import type { ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";

const LATCH: SensitiveDataLatch = {
	version: 1,
	latchedAt: "2026-10-27T10:00:00.000Z",
	source: {
		appSlug: "hr",
		toolId: "list_salaries",
		connectionProviderId: "hr-system",
		reason: "connection_restricted",
	},
};

function runAgent(input: {
	latch: SensitiveDataLatch | "unavailable";
	caller?: Record<string, unknown>;
	governance?: Record<string, unknown>;
	exactFetchApprovalEnabled?: boolean;
	active?: boolean;
}) {
	const resolveRunSensitiveDataLatch = vi.fn(async () => {
		if (input.latch === "unavailable") throw new Error("api down");
		return {
			known: true,
			latch: input.latch,
			active: input.active,
			exactFetchApprovalEnabled: input.exactFetchApprovalEnabled,
		};
	});
	return {
		server: { server: { elicitInput: vi.fn() } },
		app: { organizationId: "org-1" },
		appSlug: "cms",
		env: {},
		ctx: { waitUntil: vi.fn() },
		callerIdentity: {
			authType: "service",
			organizationId: "org-1",
			tediId: "tedi-1",
			skillRunId: "run-1",
			skillId: "skill-1",
			workflowExecutionEpoch: 0,
			...input.caller,
		},
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub(),
				resolveRunSensitiveDataLatch,
				...input.governance,
			},
		},
	} as unknown as ServerContext;
}

const publishTool = {
	toolId: "content_publish",
	title: "Publish",
	publicEgress: true,
	config: { transport: "rpc", endpoint: "cms/publish" },
};

describe("sensitive-data latch at the approval gate", () => {
	it("fails closed on egress when the latch cannot be read", async () => {
		const agent = runAgent({ latch: "unavailable" });
		const result = await requireDestructiveToolApproval(agent, publishTool, {
			readOnlyHint: false,
		});
		expect(result).toMatchObject({
			isError: true,
			_meta: {
				code: "sensitive_data_latch_unavailable",
				details: { executed: false },
			},
		});
	});

	it("refuses a durable-grant auto-approval while latched", async () => {
		const resolveToolApprovalGrant = vi.fn(async () => ({
			approved: true,
			grantId: "grant-1",
		}));
		const agent = runAgent({
			latch: LATCH,
			governance: { resolveToolApprovalGrant },
		});
		const result = await requireDestructiveToolApproval(
			agent,
			{
				toolId: "update_record",
				title: "Update",
				config: { approvalPolicy: "always" },
			},
			{ destructiveHint: true },
			{ allowSyncMrtr: false, autoConfirmAgent: true, args: {} },
		);
		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain("automatic approval");
		expect(resolveToolApprovalGrant).not.toHaveBeenCalled();
	});
});

describe("one fetch through a sensitive-data lock", () => {
	const tool = {
		toolId: "fetch_page",
		title: "Fetch page",
		publicEgress: true,
		config: {
			transport: "external",
			method: "GET" as const,
			baseUrl: "https://example.com",
			endpoint: "page",
		},
	};
	const args = { q: "reviewed" };
	it("asks for the full URL and run, then consumes only the matching human approval", async () => {
		const requestOwnerToolApproval = vi.fn(
			async (_input: { target: Record<string, unknown> }) => ({
				approved: false,
				status: "pending",
				approvalRequestId: "approval-1",
				url: "https://example.com/approval",
			}),
		);
		const agent = runAgent({
			latch: LATCH,
			exactFetchApprovalEnabled: true,
			active: true,
			caller: { kernel: true, userId: "owner-1" },
			governance: { requestOwnerToolApproval },
		});
		const result = await requireDestructiveToolApproval(
			agent,
			tool,
			{ readOnlyHint: true },
			{ args, autoConfirmAgent: true },
		);
		expect(result?.isError).toBe(true);
		expect(requestOwnerToolApproval).toHaveBeenCalledWith(
			expect.objectContaining({
				args,
				target: expect.objectContaining({
					sensitiveDataEgress: expect.objectContaining({
						runRef: { kind: "skill_run", id: "run-1" },
						latchedAt: LATCH.latchedAt,
						url: "https://example.com/page?q=reviewed",
					}),
				}),
			}),
		);
		const binding =
			requestOwnerToolApproval.mock.calls[0]![0].target.sensitiveDataEgress;
		// The platform replay is a fresh service request, outside the original run.
		agent.callerIdentity!.skillRunId = undefined;
		requestOwnerToolApproval.mockResolvedValue({
			approved: true,
			status: "consumed",
			approvalRequestId: "approval-1",
			url: "https://example.com/approval",
		});
		const extra = {
			_meta: {
				"com.tedix/approvalRequestId": "approval-1",
				"com.tedix/sensitiveDataEgress": binding,
			},
		};
		expect(
			await requireDestructiveToolApproval(
				agent,
				tool,
				{ readOnlyHint: true },
				{ args, extra },
			),
		).toBeNull();
		requestOwnerToolApproval.mockClear();
		expect(
			(
				await requireDestructiveToolApproval(
					agent,
					tool,
					{ readOnlyHint: true },
					{ args: { q: "other" }, extra },
				)
			)?.isError,
		).toBe(true);
		expect(
			(await requireDestructiveToolApproval(agent, publishTool, {}, { extra }))
				?.isError,
		).toBe(true);
		expect(requestOwnerToolApproval).not.toHaveBeenCalled();
	});
});

describe("recording a sensitive read", () => {
	beforeEach(() => resetSensitiveDataLatchCaches());

	it("retries the latch write once, then withholds the sensitive read", async () => {
		const latchRunSensitiveData = vi
			.fn<() => Promise<{ known: boolean; latch: SensitiveDataLatch | null }>>()
			.mockRejectedValueOnce(new Error("api down"))
			.mockResolvedValueOnce({ known: true, latch: LATCH });
		const agent = {
			app: { organizationId: "org-1" },
			appSlug: "hr",
			callerIdentity: { authType: "service", requestRunId: "home-1" },
			apiClient: { mcpGovernance: { latchRunSensitiveData } },
		} as unknown as ServerContext;
		expect(
			await recordSensitiveRead(
				agent,
				{ toolId: "list_salaries", sensitiveData: true },
				null,
			),
		).toBe(true);
		expect(latchRunSensitiveData).toHaveBeenCalledTimes(2);

		const failing = {
			...agent,
			callerIdentity: { authType: "service", requestRunId: "home-2" },
			apiClient: {
				mcpGovernance: {
					latchRunSensitiveData: vi.fn(async () => {
						throw new Error("api down");
					}),
				},
			},
		} as unknown as ServerContext;
		expect(
			await recordSensitiveRead(
				failing,
				{ toolId: "list_salaries", sensitiveData: true },
				null,
			),
		).toBe(false);
	});
});

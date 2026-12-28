import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";

const ids = {
	normal: "10000000-0000-4000-8000-000000000001",
	rig: "10000000-0000-4000-8000-000000000002",
};

const rows = new Map<string, ReturnType<typeof approvalRow>>();
const mocks = vi.hoisted(() => ({
	getApproval: vi.fn(),
	getApprovals: vi.fn(),
	listReceipts: vi.fn(),
	resolveApproval: vi.fn(),
}));

vi.mock("@tedix/db/queries/approval-reads", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/approval-reads")
	>()),
	getApprovalRequestById: mocks.getApproval,
	getApprovalRequestsByIds: mocks.getApprovals,
}));
vi.mock("@tedix/db/queries/approvals/resolve", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/approvals/resolve")
	>()),
	resolveApprovalRequest: mocks.resolveApproval,
}));
vi.mock("@tedix/db/queries/approval-simulations", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/approval-simulations")
	>()),
	listApprovalExecutionReceipts: mocks.listReceipts,
}));

import { tediApprovalsContractRouter } from "../rpc/routers/tedi-approvals";

function approvalRow(overrides: Record<string, unknown> = {}) {
	return {
		id: ids.normal,
		tediId: "20000000-0000-4000-8000-000000000001",
		orgId: "org-1",
		actionType: "deploy",
		description: "Approve one exact action",
		payload: { kind: "test" },
		status: "pending" as const,
		createdAt: "2026-09-22T10:00:00.000Z",
		expiresAt: "2099-09-22T10:00:00.000Z",
		resolvedAt: null,
		resolvedBy: null,
		resolution: null,
		workflowId: null,
		...overrides,
	};
}

function client() {
	const context = {
		authType: "apikey",
		apiKey: {
			id: "key-1",
			name: "test",
			organizationId: "org-1",
			scopes: ["*"],
		},
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: "org-1",
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/tedi-approvals"),
	} as BaseContext;
	return createRouterClient(tediApprovalsContractRouter, { context });
}

beforeEach(() => {
	rows.clear();
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.getApproval.mockImplementation(async (_db, id: string) => rows.get(id));
	mocks.getApprovals.mockImplementation(
		async (_db, input: { orgId: string; ids: string[] }) =>
			[...rows.values()].filter(
				(row) => row.orgId === input.orgId && input.ids.includes(row.id),
			),
	);
	mocks.listReceipts.mockResolvedValue([]);
});

describe("ordered approval manifest resolution", () => {
	it("rejects manifest drift before any effect", async () => {
		rows.set(ids.normal, approvalRow());
		const api = client();
		const manifest = await api.getReviewManifest({
			approvalRequestIds: [ids.normal],
		});
		await expect(
			api.resolveReviewManifest({
				approvalRequestIds: [ids.normal],
				expectedManifestHash: `sha256:${"0".repeat(64)}`,
				decisions: [
					{
						approvalRequestId: ids.normal,
						expectedCanonicalInputHash: manifest.actions[0]!.canonicalInputHash,
						decision: "veto",
					},
				],
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.resolveApproval).not.toHaveBeenCalled();
	});

	it("validates a later human-only decision before an earlier veto can persist", async () => {
		rows.set(ids.normal, approvalRow());
		rows.set(
			ids.rig,
			approvalRow({
				id: ids.rig,
				actionType: "product_motion_rig_admission",
				payload: { kind: "product_motion_rig_admission_v1" },
			}),
		);
		const api = client();
		const manifest = await api.getReviewManifest({
			approvalRequestIds: [ids.normal, ids.rig],
		});
		await expect(
			api.resolveReviewManifest({
				approvalRequestIds: [ids.normal, ids.rig],
				expectedManifestHash: manifest.manifestHash,
				decisions: manifest.actions.map((action) => ({
					approvalRequestId: action.approval.id,
					expectedCanonicalInputHash: action.canonicalInputHash,
					decision: "veto" as const,
				})),
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.resolveApproval).not.toHaveBeenCalled();
	});

	it("does not report success from an unrelated Home receipt", async () => {
		rows.set(
			ids.normal,
			approvalRow({
				status: "approved",
				payload: {
					kind: "home_tool_write",
					organizationId: "org-1",
					homeRunId: "run-1",
				},
			}),
		);
		mocks.listReceipts.mockResolvedValue([
			{
				id: "receipt-unrelated",
				canonicalInputHash: `sha256:${"f".repeat(64)}`,
				outcome: "succeeded",
			},
		]);
		const manifest = await client().getReviewManifest({
			approvalRequestIds: [ids.normal],
		});
		expect(manifest.actions[0]!.execution).toEqual({
			state: "unknown",
			receiptId: null,
		});
	});
});

describe("delegated recommendation", () => {
	it("rejects a changed recommendation before resolving", async () => {
		rows.set(ids.normal, approvalRow());
		await expect(
			client().resolve({
				id: ids.normal,
				status: "approved",
				delegateRecommendation: true,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.resolveApproval).not.toHaveBeenCalled();
	});
});

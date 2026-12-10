import type { ChangeRecordInput as LedgerInput } from "@tedix/agent-governance/types";
import { expect, it, vi } from "vite-plus/test";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import { admitGatewayCall } from "./gateway-adapters";
import { toolApprovalMetadata } from "./tool-risk-policy";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { AppTool, ServerContext } from "./server-context";

const tool = {
	toolId: "update_settings",
	title: "Update settings",
	inputSchema: { type: "object", properties: {} },
	config: { transport: "rpc", endpoint: "organizations/update" },
	meta: { "com.tedix/policy": { requiredRole: "admin_or_owner" } },
} satisfies Pick<
	AppTool,
	"toolId" | "title" | "inputSchema" | "config" | "meta"
>;

it("binds dispatch changes while keeping equivalent gateway mounts compatible", async () => {
	const requestOwnerToolApproval = vi.fn(
		async (_input: { target: Record<string, unknown> }) => ({
			approved: false,
			status: "pending",
			approvalRequestId: "approval",
			url: "https://example.test",
		}),
	);
	const agent = {
		appId: "example-app",
		appSlug: "example",
		app: { organizationId: "example-org" },
		callerIdentity: {
			authType: "service",
			kernel: true,
			userId: "requester",
			organizationId: "example-org",
		},
		apiClient: { mcpGovernance: { requestOwnerToolApproval } },
	} as unknown as ServerContext;
	const config = {
		...tool.config,
		staticParams: { mode: "reviewed" },
		paramMap: { input: "name" },
	};
	const mounted = {
		...config,
		_sourceAppId: agent.appId,
		_sourceAuthRequired: false,
		_sourceVisibility: "public",
		_multiOrgOrganizationId: "example-org",
		_aggregateNamespace: "settings",
	};
	const args = { input: "Example" };
	for (const current of [
		config,
		mounted,
		{ ...mounted, staticParams: { mode: "other" } },
		{ ...mounted, paramMap: { input: "description" } },
	]) {
		await admitGatewayCall({
			agent,
			tool: { ...tool, config: current },
			args,
			annotations: { destructiveHint: true },
			approval: {
				args,
				extra: { _meta: { "com.tedix/approvalRequestId": "approval" } },
			},
		});
	}
	const [direct, aggregate, changedStatic, changedMap] =
		requestOwnerToolApproval.mock.calls.map(([request]) => request.target);
	expect(direct?.dispatchHash).toMatch(/^[0-9a-f]{64}$/);
	expect(aggregate?.configHash).not.toBe(direct?.configHash);
	expect(aggregate?.dispatchHash).toBe(direct?.dispatchHash);
	expect(changedStatic?.dispatchHash).not.toBe(direct?.dispatchHash);
	expect(changedMap?.dispatchHash).not.toBe(direct?.dispatchHash);
});

it("isolates verified approvers across concurrent exact-call admissions", async () => {
	const agent = {
		server: { server: { elicitInput: vi.fn() } },
		appSlug: "example",
		app: { organizationId: "org-1" },
		callerIdentity: {
			authType: "service",
			kernel: true,
			userId: "requester",
			organizationId: "org-1",
		},
		apiClient: {
			audit: {
				appendChangeRecord: (input: LedgerInput) =>
					createInMemoryAdapters().accountability.append(input),
			},
			mcpGovernance: {
				requestOwnerToolApproval: vi.fn(async ({ args }) => ({
					approved: args.allow,
					approvedUserId: args.allow ? args.approver : undefined,
					status: args.allow ? "consumed" : "pending",
					approvalRequestId: "approval",
					url: "https://example.test",
					...(args.allow
						? {
								evidence: {
									approverId: args.approver,
									approvedAt: "2026-11-19T09:00:00.000Z",
									presentedHash: "e".repeat(64),
								},
							}
						: {}),
				})),
			},
		},
	} as unknown as ServerContext;
	const admissions = await Promise.all(
		[true, false, true].map((allow, i) => {
			const args = { allow, approver: `owner-${i}` };
			return admitGatewayCall({
				agent,
				tool,
				args,
				annotations: { destructiveHint: true },
				approval: {
					args,
					extra: { _meta: { "com.tedix/approvalRequestId": "approval" } },
				},
			});
		}),
	);
	expect(admissions.map((a) => a.verifiedOwnerToolUserId)).toEqual([
		"owner-0",
		undefined,
		"owner-2",
	]);
	expect(admissions[1]?.failure?.isError).toBe(true);
	expect(agent.callerIdentity?.approvedToolUserId).toBeUndefined();
	const records = await Promise.all(
		admissions.map((admission) => admission.settle({ status: "applied" })),
	);
	expect(records[1]).toBeNull();
	for (const i of [0, 2]) {
		const record = records[i]!;
		// The approval bound exactly the recorded arguments: same hash function.
		expect(record.approval).toEqual({
			kind: "owner_request",
			approverId: `owner-${i}`,
			approvedAt: "2026-11-19T09:00:00.000Z",
			presentedHash: "e".repeat(64),
			approvalRequestId: "approval",
			boundArgsHash: record.argsHash,
			singleUse: true,
			policy: { configHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
		});
	}
});

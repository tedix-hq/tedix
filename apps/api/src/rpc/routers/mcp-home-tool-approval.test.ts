import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	approval: vi.fn(),
	member: vi.fn(),
	run: vi.fn(),
	consume: vi.fn(),
	principal: vi.fn(),
}));
vi.mock("@tedix/db/queries/approval-reads", async (load) => ({
	...(await load<object>()),
	getApprovalRequestById: mocks.approval,
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/consumption", async (load) => ({
	...(await load<object>()),
	consumeHomeToolApprovalCall: mocks.consume,
}));
vi.mock("@tedix/db/queries/member-reads", async (load) => ({
	...(await load<object>()),
	getMemberByUserId: mocks.member,
}));
vi.mock(
	"@tedix/db/queries/external-agent-identity/principal-reads",
	async (load) => ({
		...(await load<object>()),
		getExternalAgentPrincipal: mocks.principal,
	}),
);
vi.mock("@tedix/db/queries/kernel-run-reads", async (load) => ({
	...(await load<object>()),
	getKernelRuntimeRun: mocks.run,
}));
import * as procedures from "./mcp-governance-owner-approval";

const input = {
	organizationId: "org-1",
	userId: "user-1",
	appSlug: "example-unified",
	toolName: "os.create_os_output",
	approvalRequestId: "11111111-1111-4111-8111-111111111111",
	args: {
		kind: "sheet",
		title: "Opportunities",
		workspaceId: "workspace-1",
		content: { kind: "sheet", columns: ["Topic"], rows: [["Pricing"]] },
	},
};
const payload = {
	kind: "home_tool_write",
	organizationId: input.organizationId,
	initiatedByUserId: input.userId,
	appSlug: input.appSlug,
	toolName: input.toolName,
	args: input.args,
	homeRunId: "run-1",
	conversationId: "chat-1",
	transport: "codemode",
};
const approval = {
	orgId: "org-1",
	actionType: "home.tool_write",
	status: "approved",
	resolvedBy: "user:owner-1",
	payload,
};
const owner = { status: "active", role: "owner" };
const agentApproval = {
	...approval,
	payload: { ...payload, initiatedByUserId: null },
};
const asApprover = {
	...input,
	userId: "owner-1",
	credential: "tenant" as const,
};
const run = {
	status: "running",
	conversationId: "chat-1",
	metadata: {
		approvalStatus: "approved",
		kernelWriteExecutedAt: "2026-10-25T12:00:00.000Z",
	},
};
function client(authType = "service-binding") {
	return createRouterClient(procedures, {
		context: {
			authType,
			organizationId: "org-1",
			db: {},
			env: {},
			headers: new Headers(
				authType === "service-binding" ? { "X-Service-Binding": "true" } : {},
			),
			url: new URL("https://api.test/rpc"),
			rateLimiter: { limit: async () => ({ success: true }) },
		} as BaseContext,
	});
}

async function expectDenied(
	call: Parameters<
		ReturnType<typeof client>["resolveHomeToolApproval"]
	>[0] = input,
) {
	expect(await client().resolveHomeToolApproval(call)).toEqual({
		approved: false,
	});
	expect(mocks.consume).not.toHaveBeenCalled();
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.consume.mockResolvedValue(true);
	mocks.approval.mockResolvedValue(approval);
	mocks.member.mockResolvedValue(owner);
	mocks.run.mockResolvedValue(run);
});

describe("Home approval dispatch receipt", () => {
	it("hashes what the tray showed from the stored request it consumed", async () => {
		mocks.approval.mockResolvedValue({
			...approval,
			description: "Create the sheet Opportunities",
			resolvedAt: "2026-10-25T11:59:00.000Z",
		});
		expect(await client().resolveHomeToolApproval(input)).toEqual({
			approved: true,
			evidence: {
				approverId: "owner-1",
				approvedAt: "2026-10-25T11:59:00.000Z",
				presentedHash:
					"b59a9c27e02ad03f0b7b4c7e613d6b680199f263447c0803a159610538b25616",
			},
		});
	});
	it("accepts a policy approval for a human-started run", async () => {
		mocks.approval.mockResolvedValue({ ...approval, resolvedBy: "policy" });
		expect(await client().resolveHomeToolApproval(input)).toMatchObject({
			approved: true,
			evidence: { approverId: "policy" },
		});
	});
	it.each([
		{ userId: "other-user" },
		{ appSlug: "other-app" },
		{ toolName: "other.create_os_output" },
		{
			args: {
				...input.args,
				content: { ...input.args.content, rows: [["Changed"]] },
			},
		},
	])(
		"rejects a changed caller, target or nested argument: %j",
		async (patch) => {
			await expectDenied({ ...input, ...patch });
		},
	);
	it.each([
		undefined,
		{ ...approval, orgId: "other-org" },
		{ ...approval, payload: { ...payload, organizationId: "other-org" } },
		{ ...approval, status: "pending" },
		{ ...approval, payload: { ...payload, kind: "mcp_owner_tool" } },
	])("rejects an unavailable or different approval: %j", async (row) => {
		mocks.approval.mockResolvedValue(row);
		await expectDenied();
	});
	it.each([
		undefined,
		{ ...run, status: "completed" },
		{ ...run, conversationId: "other-chat" },
		{ ...run, metadata: { approvalStatus: "approved" } },
		{ ...run, metadata: { ...run.metadata, approvalStatus: "pending" } },
	])("rejects an unclaimed or terminal run: %j", async (row) => {
		mocks.run.mockResolvedValue(row);
		await expectDenied();
	});
	it("authorizes the saved connection only when the exact call's claim succeeds", async () => {
		const connectionBinding = "a".repeat(64);
		mocks.approval.mockResolvedValue({
			...approval,
			payload: { ...payload, connectionBinding },
		});
		await expectDenied();
		await expectDenied({ ...input, connectionBinding: "b".repeat(64) });
		mocks.consume.mockResolvedValueOnce(true).mockResolvedValue(false);
		expect(
			await client().resolveHomeToolApproval({ ...input, connectionBinding }),
		).toMatchObject({ approved: true, connectionAuthorized: true });
		expect(
			await client().resolveHomeToolApproval({
				...input,
				connectionBinding,
				credential: "tenant",
			}),
		).toEqual({ approved: false });
		expect(mocks.run).toHaveBeenCalledWith(expect.anything(), {
			id: payload.homeRunId,
			organizationId: input.organizationId,
		});
	});
	it("says the person asked for the write only when the request recorded it", async () => {
		const connectionBinding = "a".repeat(64);
		const resolve = async (stored: object) => {
			mocks.approval.mockResolvedValue({
				...approval,
				payload: { ...payload, connectionBinding, ...stored },
			});
			return client().resolveHomeToolApproval({ ...input, connectionBinding });
		};
		expect(await resolve({ startedByPerson: true })).toMatchObject({
			approved: true,
			startedByPerson: true,
		});
		expect(await resolve({})).not.toHaveProperty("startedByPerson");
		mocks.consume.mockResolvedValue(false);
		expect(await resolve({ startedByPerson: true })).toEqual({
			approved: false,
		});
	});
	it("rejects a suspended initiator", async () => {
		mocks.member.mockImplementation(async (_db, _org, userId) =>
			userId === input.userId ? { ...owner, status: "suspended" } : owner,
		);
		await expectDenied();
	});
	describe("agent-started run (no initiator)", () => {
		beforeEach(() => {
			mocks.approval.mockResolvedValue(agentApproval);
		});
		it.each(["user:owner-1", "owner-1"])(
			"accepts the approving human (%s) on the tenant credential",
			async (resolvedBy) => {
				mocks.approval.mockResolvedValue({ ...agentApproval, resolvedBy });
				expect(
					await client().resolveHomeToolApproval(asApprover),
				).toMatchObject({
					approved: true,
					evidence: { approverId: "owner-1" },
				});
			},
		);
		it.each([
			["the approver's personal credential", { credential: "user" as const }],
			["another member", { userId: "user-1" }],
		])("never carries %s", async (_label, patch) => {
			await expectDenied({ ...asApprover, ...patch });
		});
		it("refuses a nonmember who resolved the receipt", async () => {
			mocks.approval.mockResolvedValue({
				...agentApproval,
				resolvedBy: "tedi_1",
			});
			mocks.member.mockResolvedValue(undefined);
			await expectDenied({ ...asApprover, userId: "tedi_1" });
		});
	});
	describe("recorded starting agent", () => {
		const agentPrincipalId = "22222222-2222-4222-8222-222222222222";
		const recordedApproval = {
			...agentApproval,
			payload: {
				...agentApproval.payload,
				initiatedByAgentPrincipalId: agentPrincipalId,
			},
		};
		const policyApproval = { ...recordedApproval, resolvedBy: "policy" };
		const policyInput = { ...asApprover, userId: undefined };
		beforeEach(() => {
			mocks.approval.mockResolvedValue(recordedApproval);
			mocks.principal.mockResolvedValue({
				status: "active",
				credentialBindingType: "owner_user",
				credentialBindingId: "agent-owner",
			});
		});
		it("returns the starting agent for a policy approval without a human identity", async () => {
			mocks.approval.mockResolvedValue(policyApproval);
			mocks.member.mockImplementation(async (_db, _org, userId) =>
				userId === "agent-owner" ? owner : undefined,
			);
			expect(await client().resolveHomeToolApproval(policyInput)).toMatchObject(
				{
					approved: true,
					evidence: { approverId: "policy" },
					initiatingAgentPrincipalId: agentPrincipalId,
				},
			);
		});
		it("refuses policy replay on a personal credential", async () => {
			mocks.approval.mockResolvedValue(policyApproval);
			await expectDenied({ ...policyInput, credential: "user" });
		});
		it("refuses policy replay when no starting agent was recorded", async () => {
			mocks.approval.mockResolvedValue({
				...agentApproval,
				resolvedBy: "policy",
			});
			await expectDenied(policyInput);
		});
		it("refuses anonymous replay of a receipt approved by a human", async () => {
			await expectDenied(policyInput);
		});
		it("refuses anonymous replay of a policy receipt bound to a human initiator", async () => {
			mocks.approval.mockResolvedValue({
				...policyApproval,
				payload: { ...policyApproval.payload, initiatedByUserId: input.userId },
			});
			await expectDenied(policyInput);
		});
		it("refuses a policy receipt when the recorded agent is suspended", async () => {
			mocks.approval.mockResolvedValue(policyApproval);
			mocks.principal.mockResolvedValue({ status: "suspended" });
			await expectDenied(policyInput);
		});
		it("refuses a human receipt when the recorded agent is missing", async () => {
			mocks.principal.mockResolvedValue(null);
			await expectDenied(asApprover);
		});
		it.each([
			["removed", undefined],
			["suspended", { status: "suspended", role: "owner" }],
			["without Home access", { status: "active", role: "viewer" }],
		])("refuses an agent whose owning member is %s", async (_, member) => {
			mocks.member.mockImplementation(async (_db, _org, userId) =>
				userId === "agent-owner" ? member : owner,
			);
			await expectDenied(asApprover);
		});
		it("honors an owning member's explicit Home grant", async () => {
			mocks.member.mockImplementation(async (_db, _org, userId) =>
				userId === "agent-owner"
					? { status: "active", role: "viewer", customPermissions: ["os:run"] }
					: owner,
			);
			expect(await client().resolveHomeToolApproval(asApprover)).toMatchObject({
				approved: true,
				initiatingAgentPrincipalId: agentPrincipalId,
			});
			expect(mocks.principal).toHaveBeenCalledWith(expect.anything(), {
				organizationId: input.organizationId,
				principalId: agentPrincipalId,
			});
		});
	});
	it("rejects public callers and another gateway organization", async () => {
		await expect(
			client("user").resolveHomeToolApproval(input),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			client().resolveHomeToolApproval({
				...input,
				organizationId: "other-org",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.approval).not.toHaveBeenCalled();
	});
});

import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	pack: vi.fn(),
	set: vi.fn(),
}));
vi.mock("@tedix/db/queries/mcp-auto-approval", async (load) => ({
	...(await load<object>()),
	listOrganizationAutoApproval: mocks.list,
	setOrganizationAutoApprovalEntry: mocks.set,
}));
vi.mock("@tedix/db/queries/kernel-runtime-support", async (load) => ({
	...(await load<object>()),
	getActivePolicyPackDefinition: mocks.pack,
}));
import { decideAutoApproval } from "@tedix/api-contract/utils/approval-policy";
import { readOrgGovernancePolicy } from "./kernel-runtime/governance-policy";
import { mcpGovernanceContractRouter } from "./mcp-governance";

function client() {
	const approvalPolicyQuery = {
		leftJoin: () => approvalPolicyQuery,
		limit: async () => [],
	};
	return createRouterClient(mcpGovernanceContractRouter, {
		context: {
			authType: "service-binding",
			organizationId: "org-1",
			db: {
				select: () => ({
					from: () => approvalPolicyQuery,
				}),
			} as unknown as BaseContext["db"],
			env: { ENVIRONMENT: "production" },
			headers: new Headers({ "X-Service-Binding": "true" }),
			url: new URL("https://api.test/rpc"),
			rateLimiter: { limit: async () => ({ success: true }) },
		} as BaseContext,
	});
}

const EMPTY = { disabledGroups: [], addedTools: [], removedTools: [] };

beforeEach(() => {
	vi.clearAllMocks();
	mocks.list.mockResolvedValue(EMPTY);
	mocks.pack.mockResolvedValue(null);
});

/** Whether an everyday default-list tool runs without a person, per path. */
async function runsWithoutAsking() {
	const toolName = "create_work_item";
	const home = await readOrgGovernancePolicy({} as BaseContext, "org-1");
	const mcp = await client().resolveAgentTransportPolicy({
		organizationId: "org-1",
	});
	const delegation = {
		risk: "low",
		content: "Summarize the open tasks",
		classId: "delegation:embodied",
	} as const;
	return {
		home: decideAutoApproval({
			kind: "kernel_write",
			policy: home,
			proposal: { appSlug: "work", toolName, riskTier: "low" },
		}).autoApprove,
		// An explicit policy replaces the default for a direct delegation.
		delegation: home?.autonomy
			? decideAutoApproval({
					kind: "autonomy",
					policy: home.autonomy,
					...delegation,
				}).autoApprove
			: home?.platformAutonomy !== false,
		mcp: decideAutoApproval({
			kind: "platform",
			toolName,
			endpoint: "workItems/create",
			policy: mcp,
			classId: `tool:work:${toolName}`,
		}).autoApprove,
		// Without this an agent's bounded write approves itself in Code Mode.
		mcpAsksForEveryClass: mcp.autonomy?.askForClasses?.includes("*") ?? false,
	};
}

describe("organization auto-approval", () => {
	it("asks a person when the settings or the policy cannot be read", async () => {
		expect(
			await client().resolveAgentTransportPolicy({ organizationId: "org-1" }),
		).not.toHaveProperty("autoApproval");
		expect(await runsWithoutAsking()).toEqual({
			home: true,
			delegation: true,
			mcp: true,
			mcpAsksForEveryClass: false,
		});
		for (const read of [mocks.list, mocks.pack]) {
			read.mockRejectedValue(new Error("database unavailable"));
			expect(await runsWithoutAsking()).toEqual({
				home: false,
				delegation: false,
				mcp: false,
				mcpAsksForEveryClass: true,
			});
			read.mockResolvedValue(read === mocks.list ? EMPTY : null);
		}
	});

	it("lets no service caller change it", async () => {
		await expect(
			client().setOrganizationAutoApproval({
				kind: "tool",
				toolName: "start_widget_preview",
				mode: "auto",
			}),
		).rejects.toThrow(/owner or admin|scope 'apps:write' required/);
		expect(mocks.set).not.toHaveBeenCalled();
	});
});

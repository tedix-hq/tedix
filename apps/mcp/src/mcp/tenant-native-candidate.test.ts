import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { prepare, presence, authority, candidateRead } = vi.hoisted(() => ({
	prepare: vi.fn(),
	presence: vi.fn(),
	authority: vi.fn(),
	candidateRead: vi.fn(),
}));
vi.mock("./tenant-policy-mount", () => ({
	prepareTenantNativePolicyMount: prepare,
}));
vi.mock(import("./tenant-policy-digest"), async (importOriginal) => ({
	...(await importOriginal()),
	tenantPolicyEffectiveToolDigest: async () => "digest",
}));
vi.mock("../lib/api-client", () => ({
	getApiClient: () => ({
		mcpGovernance: { resolveTenantPolicyOrganizationPresence: presence },
	}),
}));
vi.mock("@tedix/api-client/internal", () => ({
	getInternalApiClient: () => ({
		mcpGovernance: { resolveNativeRpcPolicyCandidate: candidateRead },
	}),
}));
vi.mock("../external-agent-aih-authority", () => ({
	resolveFreshExternalAgentAihAuthority: authority,
}));
vi.mock("./codemode-auth", () => ({
	resolveCodeModeInnerToolScopes: () => [],
}));
import {
	resolveNativePolicyCandidate,
	tenantMachinePolicyFallbackBlocked,
} from "./tenant-native-candidate";
import { tenantPolicyDescriptorDigest } from "./tenant-policy-digest";
import type { AppTool, ServerContext } from "./server-context";

const tool = {
	id: "row-1",
	toolId: "tedix__heartbeat_work_attempt",
	config: { transport: "rpc", endpoint: "/rpc/work/heartbeat" },
} as unknown as AppTool;

function agent(appId: string, tenantPolicyFenced?: boolean) {
	return {
		appId,
		env: { API_SERVICE: {} },
		callerIdentity: {
			authType: "external_agent",
			organizationId: "org",
			tenantPolicyFenced,
			externalAgentPrincipalId: "principal",
			externalAgentSessionId: "session",
			externalAgentClientRecordId: "session:record",
			clientId: "external-agent:principal",
			externalAgentMcpServerId: "server",
		},
	} as unknown as ServerContext;
}

describe("resolveNativePolicyCandidate mount reuse", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		presence.mockResolvedValue({ fenced: true });
		authority.mockResolvedValue({ scopes: [] });
		candidateRead.mockResolvedValue({
			candidate: {
				descriptor: {
					mount: { mount: "m" },
					subject: {
						principalId: "principal",
						mcpServerId: "server",
						scope: "principal",
					},
				},
				revisionId: "r",
				ruleDigest: "d",
				descriptorDigest: "dd",
				defaultAsk: true,
			},
		});
	});

	it("reuses the mount across calls but resolves it afresh to revalidate", async () => {
		const app = "root-reuse";
		prepare.mockImplementation(async () => ({
			descriptor: {
				sourceAppId: "src",
				sourceToolRowId: "row-1",
				effectiveToolDigest: "digest",
			},
			descriptorDigest: await tenantPolicyDescriptorDigest({ mount: "m" }),
		}));
		const first = await resolveNativePolicyCandidate(agent(app), tool, {});
		const second = await resolveNativePolicyCandidate(agent(app), tool, {});
		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		expect(prepare).toHaveBeenCalledTimes(1);
		await expect(first!.revalidate()).resolves.toBe(true);
		expect(prepare).toHaveBeenCalledTimes(2);
	});

	it("asks the provider afresh only when revalidating", async () => {
		prepare.mockImplementation(async () => ({
			descriptor: {
				sourceAppId: "src",
				sourceToolRowId: "row-1",
				effectiveToolDigest: "digest",
			},
			descriptorDigest: await tenantPolicyDescriptorDigest({ mount: "m" }),
		}));
		const candidate = await resolveNativePolicyCandidate(
			agent("root-fresh"),
			tool,
			{},
		);
		expect(authority).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.anything(),
			{
				fresh: false,
			},
		);
		await candidate!.revalidate();
		expect(authority).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.anything(),
			{
				fresh: true,
			},
		);
	});

	it("does not keep a mount that failed to resolve", async () => {
		const app = "root-failed";
		prepare.mockResolvedValue(null);
		await resolveNativePolicyCandidate(agent(app), tool, {});
		await resolveNativePolicyCandidate(agent(app), tool, {});
		expect(prepare).toHaveBeenCalledTimes(2);
	});

	it("uses the session's negative fence result in both policy checks", async () => {
		const caller = agent("root-unfenced", false);
		await expect(
			resolveNativePolicyCandidate(caller, tool, {}),
		).resolves.toBeNull();
		await expect(
			tenantMachinePolicyFallbackBlocked(caller, tool),
		).resolves.toBe(false);
		expect(presence).not.toHaveBeenCalled();
		expect(prepare).not.toHaveBeenCalled();
	});
});

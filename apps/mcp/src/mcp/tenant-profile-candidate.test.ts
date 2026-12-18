import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { AppTool, ServerContext } from "./server-context";

const mocks = vi.hoisted(() => ({
	target: vi.fn(),
	gateway: vi.fn(),
	candidate: vi.fn(),
	machineCandidate: vi.fn(),
	anyRoot: vi.fn(),
	app: vi.fn(),
	crossDigest: vi.fn(),
	authority: vi.fn(),
	fresh: vi.fn(),
	discovery: vi.fn(),
	profile: vi.fn(),
	prepare: vi.fn(),
	digest: vi.fn(),
	toolDigest: vi.fn(),
}));
vi.mock("./multi-org-tool-target", () => ({
	resolveMultiOrgToolTarget: mocks.target,
}));
vi.mock("../external-agent-aih-authority", () => ({
	resolveFreshExternalAgentAihAuthority: mocks.authority,
}));
vi.mock("@tedix/api-client/internal", () => ({
	getInternalApiClient: () => ({
		apps: { getByIdWithTools: mocks.app },
		mcpGovernance: {
			resolveMachinePolicyCandidate: mocks.machineCandidate,
			resolveMachinePolicyAnyRoot: mocks.anyRoot,
			resolveMachinePolicyDiscovery: mocks.discovery,
			resolveProviderIdentityProfile: mocks.profile,
		},
	}),
}));
vi.mock("../lib/api-client", () => ({
	getApiClient: () => ({
		apps: { getBySlugWithTools: mocks.gateway },
		mcpGovernance: {
			resolveTenantPolicyCandidate: mocks.candidate,
			resolveMachinePolicyCandidate: mocks.machineCandidate,
			resolveTenantPolicyDiscovery: mocks.discovery,
			resolveProviderIdentityProfile: mocks.profile,
		},
	}),
}));
vi.mock("./tenant-policy-mount", () => ({
	prepareTenantIdentityProfileMount: mocks.prepare,
}));
vi.mock("./tenant-policy-mount-resolution", () => ({
	resolveFreshPolicyMount: mocks.fresh,
}));
vi.mock("./tenant-policy-digest", () => ({
	tenantPolicyDescriptorDigest: mocks.digest,
	tenantPolicyEffectiveToolDigest: mocks.toolDigest,
	tenantPolicyCrossMountDigest: mocks.crossDigest,
}));
import { resolveTenantProfileCandidate } from "./tenant-profile-candidate";

const mount = {
	rootAppId: "root",
	mountedToolId: "gateway__edit",
	sourceAppId: "source",
	sourceToolRowId: "row",
	effectiveToolDigest: "tool-digest",
};
const probeMount = { rootAppId: "root", mountedToolId: "gateway__identity" };
const profile = {
	id: "profile",
	profileDigest: "profile-digest",
	profile: { version: 1, operation: "identity", selectors: [["id"]] },
	probeMount,
};
const candidate = {
	descriptor: {
		actorUserId: "owner",
		profileId: "profile",
		profileDigest: "profile-digest",
		accountRevisionDigest: "a".repeat(64),
		mount,
	},
	descriptorDigest: "descriptor",
	ruleDigest: "rule",
	revisionId: "revision",
	effect: {
		disposition: "allow",
		riskTier: "bounded_write",
		blastRadius: "single_resource",
	},
};
const agent = {
	env: { API_SERVICE: {} },
	callerIdentity: {
		authType: "oauth",
		userId: "owner",
		scopes: ["connections.execute"],
	},
} as unknown as ServerContext;
const tool = {
	id: "row",
	toolId: "gateway__edit",
	config: { transport: "mcp" },
} as unknown as AppTool;

beforeEach(() => {
	vi.clearAllMocks();
	mocks.target.mockReturnValue({
		organizationId: "org",
		gatewaySlug: "gateway",
	});
	mocks.gateway.mockResolvedValue({
		app: { id: "root", organizationId: "org" },
	});
	mocks.candidate.mockResolvedValue({ candidate });
	mocks.discovery.mockResolvedValue({ potential: true });
	mocks.profile.mockResolvedValue({ profile });
	mocks.prepare.mockImplementation(
		async ({ mountedToolId }: { mountedToolId: string }) => ({
			descriptorDigest:
				mountedToolId === mount.mountedToolId ? "mount" : "probe",
		}),
	);
	mocks.digest.mockImplementation(async (value: { mountedToolId?: string }) =>
		value.mountedToolId
			? value.mountedToolId === mount.mountedToolId
				? "mount"
				: "probe"
			: JSON.stringify(value),
	);
	mocks.toolDigest.mockResolvedValue("tool-digest");
	mocks.crossDigest.mockResolvedValue("cross-digest");
});

describe("profile-bound policy candidate", () => {
	it("refuses a call whose arguments change after its policy decision", async () => {
		const args = { action: "edit" };
		const result = await resolveTenantProfileCandidate(agent, tool, args);
		args.action = "delete";
		expect(await result?.probe.revalidate()).toBe(false);
	});
});

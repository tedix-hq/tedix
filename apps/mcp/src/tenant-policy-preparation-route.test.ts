import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const {
	prepare,
	probe,
	machineProbe,
	invalidateDefinitions,
	invalidateScopes,
} = vi.hoisted(() => ({
	prepare: vi.fn(),
	probe: vi.fn(),
	machineProbe: vi.fn(),
	invalidateDefinitions: vi.fn(),
	invalidateScopes: vi.fn(),
}));
vi.mock(import("./aggregate-internal-tool-cache"), async (importOriginal) => ({
	...(await importOriginal()),
	invalidateToolDefinitionsByScope: invalidateDefinitions,
}));
vi.mock(import("./aih-m2m-client-cache"), async (importOriginal) => ({
	...(await importOriginal()),
	invalidateAihM2mClientScopeCache: invalidateScopes,
}));
vi.mock("./mcp/tenant-policy-mount", () => ({
	prepareTenantPolicyMount: prepare,
	prepareTenantIdentityProfileMount: prepare,
	prepareTenantNativePolicyMount: prepare,
}));
vi.mock("./mcp/tenant-profile-probe", () => ({
	probeReviewedProviderIdentity: probe,
}));
vi.mock("./mcp/tenant-machine-probe", () => ({
	redeemAndPrepareMachineProviderProof: machineProbe,
}));
import worker, { InternalEntrypoint } from "./index";

const env = {
	ENVIRONMENT: "development",
	MCP_URL: "https://mcp.example.test",
	API_URL: "https://api.example.test",
	API_SERVICE: { fetch: vi.fn() },
} as unknown as CloudflareEnv;
const ctx = {
	waitUntil: vi.fn(),
	passThroughOnException: vi.fn(),
} as unknown as ExecutionContext;
const scopeCachePath = "/__internal/invalidate-scope-cache";

function postInternal(path: string, body: string) {
	return new InternalEntrypoint(ctx, env).fetch(
		new Request(`https://mcp.example.test${path}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body,
		}),
	);
}

function request(service: boolean) {
	return new Request(
		"https://mcp.example.test/_internal/tenant-tool-policy/prepare",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(service ? { "X-Service-Binding": "true" } : {}),
			},
			body: JSON.stringify({
				organizationId: "org",
				rootAppId: "root",
				mountedToolId: "app__tool",
			}),
		},
	);
}

describe("tenant policy mount preparation ingress", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		prepare.mockResolvedValue({
			descriptor: { version: 1 },
			descriptorDigest: "digest",
		});
		probe.mockResolvedValue("c".repeat(64));
		machineProbe.mockResolvedValue({ receiptId: "proof" });
	});
	it("rejects public requests even when they forge the service header", async () => {
		const response = await worker.fetch(request(true), env, ctx);
		expect(response.status).toBe(403);
		expect(prepare).not.toHaveBeenCalled();
	});
	it("keeps machine proof redemption behind the internal binding", async () => {
		const request = () =>
			new Request(
				"https://mcp.example.test/_internal/tenant-tool-policy/probe-machine",
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Service-Binding": "true",
					},
					body: JSON.stringify({
						organizationId: "org",
						receiptId: "receipt",
						exampleArgs: { page: "one" },
						principalId: "untrusted",
					}),
				},
			);
		expect((await worker.fetch(request(), env, ctx)).status).toBe(403);
		expect(machineProbe).not.toHaveBeenCalled();
		const response = await new InternalEntrypoint(ctx, env).fetch(request());
		expect(await response.json()).toEqual({ receiptId: "proof" });
		expect(machineProbe).toHaveBeenCalledWith(
			expect.not.objectContaining({ principalId: "untrusted" }),
		);
	});

	it.each([
		"probe-machine",
		"probe-profile",
		"prepare",
		"prepare-profile",
		"prepare-native",
	])("rejects malformed JSON on %s", async (route) => {
		const response = await postInternal(
			`/_internal/tenant-tool-policy/${route}`,
			"{",
		);
		expect(response.status).toBe(400);
	});
});

describe("internal scope cache invalidation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each(["{", "null", "[]", '{"mcpServerId":12}'])(
		"rejects invalid body %s without invalidating either cache",
		async (body) => {
			const response = await postInternal(scopeCachePath, body);
			expect(response.status).toBe(400);
			expect(invalidateDefinitions).not.toHaveBeenCalled();
			expect(invalidateScopes).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ body: "{}", filter: undefined, cleared: 0 },
		{
			body: '{"mcpServerId":"server"}',
			filter: { mcpServerId: "server" },
			cleared: 2,
		},
	])("invalidates both caches for $body", async ({ body, filter, cleared }) => {
		invalidateScopes.mockReturnValueOnce(cleared);
		const response = await postInternal(scopeCachePath, body);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, cleared });
		expect(invalidateDefinitions).toHaveBeenCalledOnce();
		expect(invalidateScopes).toHaveBeenCalledExactlyOnceWith(filter);
	});

	it("surfaces invalidation failures", async () => {
		invalidateDefinitions.mockImplementationOnce(() => {
			throw new Error("Cache invalidation failed");
		});
		const response = await postInternal(scopeCachePath, "{}");
		expect(response.status).toBe(503);
		expect(await response.json()).not.toHaveProperty("ok", true);
	});
});

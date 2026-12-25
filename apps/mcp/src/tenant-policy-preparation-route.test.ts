import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { prepare, machineProbe, invalidateDefinitions, invalidateScopes } =
	vi.hoisted(() => ({
		prepare: vi.fn(),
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

function serviceRequest(path: string, body: string) {
	return new Request(`https://mcp.example.test${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Service-Binding": "true",
		},
		body,
	});
}

function postInternal(path: string, body: string) {
	return new InternalEntrypoint(ctx, env).fetch(serviceRequest(path, body));
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("tenant policy mount preparation ingress", () => {
	it("rejects public requests even when they forge the service header", async () => {
		const request = serviceRequest(
			"/_internal/tenant-tool-policy/prepare",
			JSON.stringify({
				organizationId: "org",
				rootAppId: "root",
				mountedToolId: "app__tool",
			}),
		);
		const response = await worker.fetch(request, env, ctx);
		expect(response.status).toBe(403);
		expect(prepare).not.toHaveBeenCalled();
	});
	it("keeps machine proof redemption behind the internal binding", async () => {
		machineProbe.mockResolvedValueOnce({ receiptId: "proof" });
		const request = serviceRequest(
			"/_internal/tenant-tool-policy/probe-machine",
			JSON.stringify({
				organizationId: "org",
				receiptId: "receipt",
				exampleArgs: { page: "one" },
				principalId: "untrusted",
			}),
		);
		expect((await worker.fetch(request.clone(), env, ctx)).status).toBe(403);
		expect(machineProbe).not.toHaveBeenCalled();
		const response = await new InternalEntrypoint(ctx, env).fetch(request);
		expect(response.ok).toBe(true);
		expect(await response.json()).toEqual({ receiptId: "proof" });
		expect(machineProbe).toHaveBeenCalledWith(
			expect.not.objectContaining({ principalId: "untrusted" }),
		);
	});

	it.each(["probe-machine", "probe-profile", "prepare"])(
		"rejects malformed JSON on %s",
		async (route) => {
			const response = await postInternal(
				`/_internal/tenant-tool-policy/${route}`,
				"{",
			);
			expect(response.status).toBe(400);
		},
	);
});

describe("internal scope cache invalidation", () => {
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
		{ body: "{}", filter: undefined },
		{
			body: '{"mcpServerId":"server"}',
			filter: { mcpServerId: "server" },
		},
	])("invalidates both caches for $body", async ({ body, filter }) => {
		const response = await postInternal(scopeCachePath, body);
		expect(response.status).toBe(200);
		expect(invalidateDefinitions).toHaveBeenCalledOnce();
		expect(invalidateScopes).toHaveBeenCalledExactlyOnceWith(filter);
	});

	it("surfaces invalidation failures", async () => {
		invalidateDefinitions.mockImplementationOnce(() => {
			throw new Error("Cache invalidation failed");
		});
		const response = await postInternal(scopeCachePath, "{}");
		expect(response.status).toBe(503);
	});
});

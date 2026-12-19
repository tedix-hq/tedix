import { beforeEach, expect, it, vi } from "vite-plus/test";

/**
 * Two visitors share one embedded tedi. A visitor may decide only the
 * confirmation its own session requested; another session's token must not
 * reach tediApprovals/resolve.
 */
const mocks = vi.hoisted(() => ({
	callRpc: vi.fn<(path: string, input: unknown) => Promise<unknown>>(),
	authenticate: vi.fn(),
}));

vi.mock("@tedix/api-client/internal", () => ({
	callRpc: mocks.callRpc,
	serviceBindingFetch: vi.fn(() => vi.fn()),
}));
vi.mock("../src/worker-auth", () => ({
	authenticateEmbeddedCapability: mocks.authenticate,
}));

import { createEmbeddedCapabilityAdapter } from "../src/embedded-capability-adapter";

const tedi = { id: "tedi-1", orgId: "org-1", slug: "shop" } as Parameters<
	typeof createEmbeddedCapabilityAdapter
>[2];
const env = { API_SERVICE: {} } as Cloudflare.Env;

const pending = {
	tediId: "tedi-1",
	actionType: "embedded_user_confirmation",
	payload: { sessionKey: "embed:alice" },
};

function adapter() {
	return createEmbeddedCapabilityAdapter(
		new Request("https://tedi.example/embed", {
			headers: { Origin: "https://host.example" },
		}),
		env,
		tedi,
	);
}

const signal = new AbortController().signal;

beforeEach(() => {
	mocks.callRpc.mockReset();
	mocks.authenticate.mockImplementation(async (token: string) => ({
		claims: { sub: token, sessionKey: `embed:${token}` },
		origin: "https://host.example",
	}));
});

it("rejects another session's approval and leaves it pending", async () => {
	mocks.callRpc.mockResolvedValueOnce(pending);
	await expect(
		adapter().resolveApproval("bob", "a-1", true, signal),
	).rejects.toThrow("Approval not found");
	expect(mocks.callRpc.mock.calls.map(([path]) => path)).toEqual([
		"tediApprovals/getById",
	]);
});

it("rejects approvals that are not embedded confirmations", async () => {
	mocks.callRpc.mockResolvedValueOnce({
		...pending,
		actionType: "mcp.tool_call",
	});
	await expect(
		adapter().resolveApproval("alice", "a-1", true, signal),
	).rejects.toThrow("Approval not found");
	expect(mocks.callRpc).toHaveBeenCalledTimes(1);
});

it("resolves the visitor's own approval", async () => {
	mocks.callRpc
		.mockResolvedValueOnce(pending)
		.mockResolvedValueOnce({ id: "a-1" });
	await adapter().resolveApproval("alice", "a-1", false, signal);
	expect(mocks.callRpc.mock.calls[1]?.slice(0, 2)).toEqual([
		"tediApprovals/resolve",
		{ id: "a-1", status: "rejected" },
	]);
});

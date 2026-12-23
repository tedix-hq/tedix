import { afterEach, expect, it, vi } from "vite-plus/test";
import { RpcCallError } from "@tedix/api-client/internal";
import { revokeInstallation } from "./revoke-installation";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@tedix/api-client/internal", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/api-client/internal")>()),
	callRpc: rpc,
	serviceBindingFetch: (binding: unknown) => binding,
}));
afterEach(() => vi.resetAllMocks());

it("forwards a revocation proof only for the requested resource through the service binding", async () => {
	rpc.mockResolvedValue({ revoked: true });
	const binding = { fetch: vi.fn() };
	const request = new Request("https://connect.example.test/mcp/revoke", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			resourceUrl: "https://other.example/mcp",
			accessToken: "signed-proof",
			refreshToken: "refresh-token",
		}),
	});
	expect(
		await (
			await revokeInstallation(request, {
				API_SERVICE: binding,
			} as unknown as CloudflareEnv)
		).json(),
	).toEqual({ revoked: true });
	expect(rpc).toHaveBeenCalledWith(
		"organizations/revokeMcpInstallation",
		{
			resourceUrl: "https://connect.example.test/mcp",
			accessToken: "signed-proof",
			refreshToken: "refresh-token",
		},
		expect.objectContaining({
			fetch: binding,
			headers: { "X-Service-Binding": "true" },
		}),
	);
});

it("answers 400 for a malformed body and passes API 4xx through, keeping 503 for outages", async () => {
	const env = { API_SERVICE: { fetch: vi.fn() } } as unknown as CloudflareEnv;
	const post = (body: string) =>
		revokeInstallation(
			new Request("https://connect.example.test/mcp/revoke", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body,
			}),
			env,
		);
	const valid = JSON.stringify({
		accessToken: "proof",
		refreshToken: "refresh",
	});
	expect((await post("not json")).status).toBe(400);
	expect((await post(JSON.stringify({ accessToken: "proof" }))).status).toBe(
		400,
	);
	expect(rpc).not.toHaveBeenCalled();
	for (const [upstream, expected] of [
		[401, 401],
		[404, 404],
		[429, 429],
		[500, 503],
	] as const) {
		rpc.mockRejectedValueOnce(
			new RpcCallError(
				"organizations/revokeMcpInstallation",
				upstream,
				"",
				"",
				null,
			),
		);
		expect((await post(valid)).status).toBe(expected);
	}
	rpc.mockRejectedValueOnce(new Error("provider unavailable"));
	expect((await post(valid)).status).toBe(503);
});

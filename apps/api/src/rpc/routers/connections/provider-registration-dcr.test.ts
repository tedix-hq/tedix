import { describe, expect, it, vi } from "vite-plus/test";
import { useFakeAbortTimeouts } from "../../../../test/fake-abort-timeout";
import {
	MCP_DCR_MAX_RESPONSE_BYTES,
	MCP_DCR_TIMEOUT_MS,
	registerMcpOAuthClientForDescope,
} from "./provider-dcr";

const register = (fetchFn: typeof fetch) =>
	registerMcpOAuthClientForDescope({
		dcrUrl: "https://auth.example.com/register",
		name: "Example",
		tokenEndpointAuthMethodsSupported: ["none"],
		fetchFn,
	});

describe("registerMcpOAuthClientForDescope upstream limits", () => {
	it("fails with BAD_GATEWAY when the upstream never responds", async () => {
		useFakeAbortTimeouts();
		const fetchFn = vi.fn(() => new Promise<Response>(() => {}));
		const result = register(fetchFn as unknown as typeof fetch);
		const assertion = expect(result).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
		await vi.advanceTimersByTimeAsync(MCP_DCR_TIMEOUT_MS);
		await assertion;
		expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
	});

	it("rejects a redirect instead of following it", async () => {
		const fetchFn = vi.fn(
			async () =>
				new Response(null, {
					status: 307,
					headers: { location: "http://169.254.169.254/" },
				}),
		);
		await expect(
			register(fetchFn as unknown as typeof fetch),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: expect.stringContaining("redirected"),
		});
		expect(fetchFn).toHaveBeenCalledTimes(1);
	});

	it("reports the upstream failure status without exposing its body", async () => {
		await expect(
			register(async () => new Response("SECRET-DETAIL", { status: 400 })),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Upstream MCP DCR registration failed (400)",
		});
	});

	it("rejects a response body over the size cap", async () => {
		const fetchFn = vi.fn(
			async () => new Response("x".repeat(MCP_DCR_MAX_RESPONSE_BYTES + 1)),
		);
		await expect(
			register(fetchFn as unknown as typeof fetch),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: expect.stringContaining("exceeds"),
		});
	});

	it("rejects a successful response with a JSON null body as missing client_id", async () => {
		await expect(
			register(async () => Response.json(null, { status: 200 })),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Upstream MCP DCR response missing client_id",
		});
	});

	it("still registers a client from a normal response", async () => {
		const fetchFn = vi.fn(async () =>
			Response.json({ client_id: "abc" }, { status: 201 }),
		);
		await expect(
			register(fetchFn as unknown as typeof fetch),
		).resolves.toMatchObject({
			clientId: "abc",
			tokenEndpointAuthMethod: "none",
		});
	});
});

import { gatewayReadBinding } from "./gateway-read-cache";
import { describe, expect, it, vi } from "vite-plus/test";
import { getApiClient } from "./api-client";

describe("MCP edge API service role", () => {
	it("delegates only the reviewed control-plane read scopes", async () => {
		const fetch = vi.fn(async (request: Request) => {
			expect(new URL(request.url).origin).toBe("https://api");
			expect(request.headers.get("X-Service-Binding")).toBe("true");
			expect(request.headers.get("X-Tedix-Tedi-Scopes")).toBe(
				"apps:read tedis:read",
			);
			return Response.json({ json: { id: "app-1" } });
		});
		const client = getApiClient({
			serviceFetch: { fetch } as unknown as Fetcher,
		});
		await client.apps.get({
			appId: "00000000-0000-4000-8000-000000000001",
		});
		expect(fetch).toHaveBeenCalledOnce();
	});
});

describe("gateway authority read cache", () => {
	const grantRequest = () =>
		new Request("https://api/rpc/organizations/verifyMultiOrgMcpGrant", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Tedix-External-Agent-Session-Id": "session",
			},
			body: JSON.stringify({ json: {} }),
		});

	it("refuses a revoked grant on the next call without waiting for cache expiry", async () => {
		let allowed = true;
		const cached = gatewayReadBinding({
			fetch: async () => Response.json({ json: { allowed } }),
		});
		expect(await (await cached.fetch(grantRequest())).json()).toEqual({
			json: { allowed: true },
		});
		allowed = false;
		expect(await (await cached.fetch(grantRequest())).json()).toEqual({
			json: { allowed: false },
		});
	});

	it("does not replay a provider timeout to a request whose read never ran", async () => {
		const fetch = vi.fn(async () =>
			Response.json({
				json: { allowed: false, reason: "provider_timeout", organizations: [] },
			}),
		);
		const cached = gatewayReadBinding({ fetch });
		const reason = async () =>
			(
				(await (await cached.fetch(grantRequest())).json()) as {
					json: { reason: string };
				}
			).json.reason;
		expect(await reason()).toBe("provider_timeout");
		expect(await reason()).toBe("provider_unavailable");
		expect(fetch).toHaveBeenCalledOnce();
	});
});

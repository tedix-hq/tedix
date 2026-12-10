import { describe, expect, it, vi } from "vite-plus/test";

import { logoutDescopeSession, selectDescopeTenantSession } from "./web.ts";

describe("selectDescopeTenantSession", () => {
	it("surfaces a rotated refresh token that arrives only as a Set-Cookie (cookie-managed projects)", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(
					JSON.stringify({ refreshJwt: "", sessionJwt: "minted-session" }),
					{
						headers: {
							"Content-Type": "application/json",
							"Set-Cookie":
								"DSR=rotated-via-cookie; Max-Age=2419200; Path=/; HttpOnly; Secure",
						},
						status: 200,
					},
				),
		);

		const selected = await selectDescopeTenantSession({
			baseUrl: "https://auth.tedix.dev",
			fetch: fetchMock as unknown as typeof fetch,
			projectId: "P-test",
			refreshToken: "consumed-refresh",
			tenantId: "org_tedix",
		});

		expect(selected).toEqual({
			refreshCookieMaxAge: 2_419_200,
			refreshJwt: "rotated-via-cookie",
			sessionJwt: "minted-session",
		});
	});
});

describe("logoutDescopeSession", () => {
	it("revokes without exposing the refresh token", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
		await expect(
			logoutDescopeSession({
				baseUrl: "https://auth.tedix.dev",
				fetch: fetchMock as unknown as typeof fetch,
				projectId: "P-test",
				refreshToken: "logout-refresh",
			}),
		).resolves.toBe("revoked");
		const [url, init] = fetchMock.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("https://auth.tedix.dev/v1/auth/logout");
		expect(new Headers(init.headers).get("authorization")).toBe(
			"Bearer P-test",
		);
		expect(new Headers(init.headers).get("cookie")).toBe("DSR=logout-refresh");
	});
});

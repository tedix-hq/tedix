import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DescopeAccessKeyExchange } from "./access-key-exchange";

function fakeJwt(exp: number): string {
	return [
		"eyJhbGciOiJub25lIn0",
		btoa(JSON.stringify({ exp })).replace(/=/g, ""),
		"signature",
	].join(".");
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("DescopeAccessKeyExchange", () => {
	it("exchanges an access key once and caches the session JWT", async () => {
		const jwt = fakeJwt(Math.floor(Date.now() / 1000) + 900);
		const fetchMock = vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) => {
				return new Response(JSON.stringify({ sessionJwt: jwt }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			},
		);

		const auth = new DescopeAccessKeyExchange({
			descopeAccessKey: "ak_test",
			descopeProjectId: "P123",
			fetch: fetchMock as unknown as typeof fetch,
		});

		await expect(auth.getAuthHeader()).resolves.toBe(`Bearer ${jwt}`);
		await expect(auth.getAuthHeader()).resolves.toBe(`Bearer ${jwt}`);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const calls = fetchMock.mock.calls as unknown as Array<
			[RequestInfo | URL, RequestInit?]
		>;
		expect(calls[0]?.[0]).toBe(
			"https://auth.tedix.dev/v1/auth/accesskey/exchange",
		);
	});
});

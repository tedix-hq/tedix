import { describe, expect, it, vi } from "vite-plus/test";
import { exchangeScanClientCredentials } from "./mcp-scan-auth.ts";

const CRED = "client-id:client-secret";

function mockFetch(impl: (url: string, init?: RequestInit) => Response) {
	return vi.fn(async (url: unknown, init?: unknown) =>
		impl(String(url), init as RequestInit | undefined),
	) as unknown as typeof fetch;
}

describe("exchangeScanClientCredentials", () => {
	it("rejects SSRF-unsafe token URLs without sending a request", async () => {
		const fetchImpl = mockFetch(
			() =>
				new Response(JSON.stringify({ access_token: "t" }), { status: 200 }),
		);

		expect(
			await exchangeScanClientCredentials(
				CRED,
				"http://cg.example.com/token",
				fetchImpl,
			),
		).toBe(null);
		expect(
			await exchangeScanClientCredentials(
				CRED,
				"https://192.168.1.10/token",
				fetchImpl,
			),
		).toBe(null);
		expect(
			await exchangeScanClientCredentials(
				CRED,
				"https://api.tedix.dev/token",
				fetchImpl,
			),
		).toBe(null);
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

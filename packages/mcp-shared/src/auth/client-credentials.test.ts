import { describe, expect, it, vi } from "vite-plus/test";
import { exchangeClientCredentials } from "./client-credentials";
const CRED = "client-id:client-secret";

function mockFetch(impl: (url: string, init?: RequestInit) => Response) {
	return vi.fn(async (url: string, init?: RequestInit) => impl(url, init));
}

describe("exchangeClientCredentials", () => {
	it("rejects SSRF-unsafe token URLs before any request is sent", async () => {
		const fetchFn = mockFetch(
			() =>
				new Response(JSON.stringify({ access_token: "t" }), { status: 200 }),
		);

		expect(
			await exchangeClientCredentials(CRED, "http://cg.example.com/token", {
				fetchFn,
			}),
		).toEqual({ ok: false, error: "Invalid token URL: URL must use HTTPS" });
		expect(
			await exchangeClientCredentials(CRED, "https://api.tedix.dev/token", {
				fetchFn,
			}),
		).toEqual({ ok: false, error: "Invalid token URL: Blocked host" });
		expect(
			await exchangeClientCredentials(CRED, "https://192.168.1.10/token", {
				fetchFn,
			}),
		).toEqual({
			ok: false,
			error: "Invalid token URL: Cannot connect to private networks",
		});
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("parses a normal token response", async () => {
		const fetchFn = mockFetch(
			() =>
				new Response(
					JSON.stringify({
						access_token: "tok",
						expires_in: 3600,
						token_type: "Bearer",
					}),
					{ status: 200 },
				),
		);

		expect(
			await exchangeClientCredentials(CRED, "https://auth.example.com/token", {
				fetchFn,
			}),
		).toEqual({
			ok: true,
			token: {
				accessToken: "tok",
				expiresInSeconds: 3600,
				tokenType: "Bearer",
			},
		});
	});

	it("stops reading a 200 body past the cap without buffering it", async () => {
		const chunk = new Uint8Array(16 * 1024).fill(0x20);
		let pulls = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++;
					controller.enqueue(chunk);
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);
		const fetchFn = mockFetch(() => new Response(body, { status: 200 }));

		expect(
			await exchangeClientCredentials(CRED, "https://auth.example.com/token", {
				fetchFn,
			}),
		).toEqual({ ok: false, error: "Token exchange response too large" });
		expect(pulls).toBeLessThanOrEqual(6);
		expect(cancelled).toBe(true);
	});

	it("returns ok: false when the token endpoint never responds", async () => {
		let signal: AbortSignal | undefined;
		const fetchFn = vi.fn((_url: string, init?: RequestInit) => {
			signal = init?.signal ?? undefined;
			return new Promise<Response>(() => {});
		});

		const started = Date.now();
		const result = await exchangeClientCredentials(
			CRED,
			"https://auth.example.com/token",
			{ fetchFn, timeoutMs: 50 },
		);

		expect(result).toEqual({ ok: false, error: "Token exchange timed out" });
		expect(Date.now() - started).toBeLessThan(1000);
		expect(signal?.aborted).toBe(true);
	});
});

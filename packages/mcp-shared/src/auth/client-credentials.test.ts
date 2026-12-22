import { describe, expect, it, vi } from "vite-plus/test";
import { exchangeClientCredentials } from "./client-credentials";
const CRED = "client-id:client-secret";

describe("exchangeClientCredentials", () => {
	it("rejects SSRF-unsafe token URLs before any request is sent", async () => {
		const fetchFn = vi.fn();

		for (const url of [
			"http://cg.example.com/token",
			"https://api.tedix.dev/token",
			"https://192.168.1.10/token",
		]) {
			const result = await exchangeClientCredentials(CRED, url, { fetchFn });
			expect(result, url).toMatchObject({
				ok: false,
				error: expect.any(String),
			});
		}
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("parses a normal token response", async () => {
		const fetchFn = async () =>
			Response.json({
				access_token: "tok",
				expires_in: 3600,
				token_type: "Bearer",
			});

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
		const fetchFn = async () => new Response(body);

		expect(
			await exchangeClientCredentials(CRED, "https://auth.example.com/token", {
				fetchFn,
			}),
		).toMatchObject({ ok: false, error: expect.any(String) });
		expect(pulls).toBeLessThanOrEqual(6);
		expect(cancelled).toBe(true);
	});

	it("returns ok: false when the token endpoint never responds", async () => {
		let signal: AbortSignal | undefined;
		const fetchFn = (_url: string, init?: RequestInit) => {
			signal = init?.signal ?? undefined;
			return new Promise<Response>(() => {});
		};

		const started = Date.now();
		const result = await exchangeClientCredentials(
			CRED,
			"https://auth.example.com/token",
			{ fetchFn, timeoutMs: 50 },
		);

		expect(result).toMatchObject({ ok: false, error: expect.any(String) });
		expect(Date.now() - started).toBeLessThan(1000);
		expect(signal?.aborted).toBe(true);
	});
});

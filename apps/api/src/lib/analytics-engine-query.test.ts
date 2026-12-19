import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { AEQueryError, queryAE } from "./analytics-engine-query";

const env = {
	CF_ACCOUNT_ID: "account",
	CF_ANALYTICS_TOKEN: "token",
} as CloudflareEnv;

describe("queryAE error body", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("keeps the status and a short snippet of a large non-OK body", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("x".repeat(1_000_000), { status: 500 })),
		);

		const error = (await queryAE(env, "SELECT 1", "big").catch(
			(e: unknown) => e,
		)) as AEQueryError;

		expect(error).toBeInstanceOf(AEQueryError);
		expect(error.status).toBe(500);
		expect(error.message).toContain("(500)");
		expect(error.message.length).toBeLessThanOrEqual(500);
	});
});

describe("queryAE timeout", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("rejects a hung request with AEQueryError and frees its slot for the next queued query", async () => {
		vi.useFakeTimers();
		const hungSignals: AbortSignal[] = [];
		const fetchMock = vi.fn(
			(_url: string, init: RequestInit) =>
				new Promise<Response>((resolve, reject) => {
					const signal = init.signal as AbortSignal;
					if (hungSignals.length < 6) {
						hungSignals.push(signal);
						signal.addEventListener("abort", () => reject(signal.reason));
						return;
					}
					resolve(Response.json({ data: [{ n: 1 }], rows: 1 }));
				}),
		);
		vi.stubGlobal("fetch", fetchMock);

		const hung = Array.from({ length: 6 }, (_, i) =>
			queryAE(env, "SELECT 1", `hung-${i}`).then(
				() => undefined,
				(error: unknown) => error,
			),
		);
		const queued = queryAE(env, "SELECT 2", "queued");
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchMock).toHaveBeenCalledTimes(6);

		await vi.advanceTimersByTimeAsync(15_000);

		const errors = await Promise.all(hung);
		for (const [i, error] of errors.entries()) {
			expect(error).toBeInstanceOf(AEQueryError);
			expect((error as AEQueryError).queryName).toBe(`hung-${i}`);
			expect((error as Error).message).toContain("timed out");
		}
		await expect(queued).resolves.toMatchObject({ rows: 1 });
		expect(fetchMock).toHaveBeenCalledTimes(7);
	});
});

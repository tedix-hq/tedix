import { describe, expect, it, vi } from "vite-plus/test";
import { callRpc } from "./internal";

describe("callRpc", () => {
	it("does not retry writes unless the caller explicitly opts in", async () => {
		const fetchMock = vi.fn(async () =>
			Response.json(
				{ json: { message: "unavailable" } },
				{ status: 503, statusText: "Service Unavailable" },
			),
		);

		await expect(
			callRpc(
				"memory/learn",
				{ content: "fact" },
				{
					apiUrl: "https://api.tedix.dev",
					fetch: fetchMock as typeof fetch,
				},
			),
		).rejects.toMatchObject({
			name: "RpcCallError",
			path: "memory/learn",
			status: 503,
		});
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it("gives a request a fresh budget when its timer fires after a stall", async () => {
		vi.useFakeTimers();
		try {
			let settled = false;
			const fetchMock = vi.fn(
				(_input: unknown, init?: RequestInit) =>
					new Promise<Response>((_resolve, reject) =>
						init?.signal?.addEventListener("abort", () =>
							reject(init.signal?.reason),
						),
					),
			);
			const call = callRpc(
				"cognitiveRuntime/rankSkills",
				{},
				{
					apiUrl: "https://api.tedix.dev",
					fetch: fetchMock as unknown as typeof fetch,
					timeoutMs: 10_000,
				},
			).catch((error: Error) => {
				settled = true;
				return error;
			});
			await vi.advanceTimersByTimeAsync(0);
			vi.setSystemTime(Date.now() + 15_000);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(await call).toMatchObject({
				message: expect.stringContaining("timed out after 10000ms"),
			});
		} finally {
			vi.useRealTimers();
		}
	});
});

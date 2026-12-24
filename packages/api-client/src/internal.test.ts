import { expect, it, vi } from "vite-plus/test";
import { callRpc } from "./internal";

it("callRpc gives a request one fresh timeout budget after a stall", async () => {
	vi.useFakeTimers();
	try {
		const onRejected = vi.fn();
		void callRpc(
			"cognitiveRuntime/rankSkills",
			{},
			{
				apiUrl: "https://api.tedix.dev",
				fetch: () => new Promise<Response>(() => {}),
				timeoutMs: 10_000,
			},
		).catch(onRejected);

		vi.setSystemTime(Date.now() + 15_000);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(onRejected).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(onRejected).toHaveBeenCalledWith(
			expect.objectContaining({
				message: expect.stringContaining("timed out"),
			}),
		);
	} finally {
		vi.useRealTimers();
	}
});

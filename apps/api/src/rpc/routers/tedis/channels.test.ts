import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { validateChannelToken } from "./channels";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("validateChannelToken telegram", () => {
	it("cancels a streamed response as soon as it exceeds 64 KiB", async () => {
		const cancel = vi.fn();
		const pull = vi.fn((controller: ReadableStreamDefaultController) => {
			controller.enqueue(new Uint8Array(64 * 1024 + 1));
			if (pull.mock.calls.length > 1) controller.close();
		});
		const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));

		await expect(
			validateChannelToken("telegram", "123456:secret"),
		).resolves.toEqual({
			valid: false,
			error: "Connection failed",
		});
		expect(pull).toHaveBeenCalledTimes(1);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it.each([
		[401, "Invalid token"],
		[404, "Invalid token"],
		[502, "Connection failed"],
	])(
		"rejects HTTP %i without reading its non-JSON body",
		async (status, error) => {
			const pull = vi.fn((controller: ReadableStreamDefaultController) => {
				controller.enqueue(new TextEncoder().encode("<html>error</html>"));
				controller.close();
			});
			const body = new ReadableStream({ pull }, { highWaterMark: 0 });
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(new Response(body, { status })),
			);

			await expect(
				validateChannelToken("telegram", "123456:secret"),
			).resolves.toEqual({
				valid: false,
				error,
			});
			expect(pull).not.toHaveBeenCalled();
		},
	);

	it("returns the bot details from a successful getMe response", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(
				Response.json({
					ok: true,
					result: { username: "test_bot", id: 123456 },
				}),
			),
		);

		await expect(
			validateChannelToken("telegram", "123456:secret"),
		).resolves.toEqual({
			valid: true,
			botUsername: "test_bot",
			botId: "123456",
		});
	});

	it("aborts a stalled Telegram call, reports a timeout and logs the error class only", async () => {
		const timedOut = AbortSignal.abort(
			new DOMException("signal timed out", "TimeoutError"),
		);
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(timedOut);
		const fetchMock = vi.fn(
			(_url: string, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason),
					);
					if (init?.signal?.aborted) reject(init.signal.reason);
				}),
		);
		vi.stubGlobal("fetch", fetchMock);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		const result = await validateChannelToken(
			"telegram",
			"123456:secret-token",
		);

		expect(result).toEqual({ valid: false, error: "Connection timed out" });
		expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(timedOut);
		expect(warn).toHaveBeenCalledWith("[Tedis] Channel token test failed", {
			channel: "telegram",
			errorClass: "TimeoutError",
		});
		expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token");
	});
});

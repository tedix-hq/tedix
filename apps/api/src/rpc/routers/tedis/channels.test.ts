import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { validateChannelToken } from "./channels";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("validateChannelToken telegram", () => {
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

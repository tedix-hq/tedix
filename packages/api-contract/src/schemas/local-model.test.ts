import { afterEach, expect, it, vi } from "vite-plus/test";
import { localModelFetch } from "./local-model";

const baseUrl = "http://localhost:1234/v1";
const completionUrl = `${baseUrl}/chat/completions`;

afterEach(() => {
	vi.restoreAllMocks();
});

it("rejects with a timeout error even when the local fetch never settles", async () => {
	const deadline = new AbortController();
	const timeout = vi
		.spyOn(AbortSignal, "timeout")
		.mockReturnValue(deadline.signal);
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(() => new Promise(() => {}));
	const result = localModelFetch(baseUrl)(completionUrl, { method: "POST" });
	const rejection = expect(result).rejects.toThrow(
		"The local model server did not respond within 120 seconds",
	);

	await Promise.resolve();
	expect(timeout).toHaveBeenCalledWith(120_000);
	const signal = fetch.mock.calls[0]?.[1]?.signal;
	expect(signal?.aborted).toBe(false);
	deadline.abort(new DOMException("Timed out", "TimeoutError"));

	await rejection;
	expect(signal?.aborted).toBe(true);
});

it("preserves the caller's cancellation reason for a pending fetch", async () => {
	const controller = new AbortController();
	vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));
	const result = localModelFetch(baseUrl)(completionUrl, {
		method: "POST",
		signal: controller.signal,
	});
	const reason = new Error("Caller canceled");
	const rejection = expect(result).rejects.toBe(reason);

	await Promise.resolve();
	controller.abort(reason);
	await rejection;
});

import { afterEach, expect, it, vi } from "vite-plus/test";
import { localModelFetch } from "./local-model";

const baseUrl = "http://localhost:1234/v1";
const completionUrl = `${baseUrl}/chat/completions`;

afterEach(() => {
	vi.restoreAllMocks();
});

it("rejects with a timeout error even when the local fetch never settles", async () => {
	const deadline = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(() => new Promise(() => {}));
	const result = localModelFetch(baseUrl)(completionUrl, { method: "POST" });
	const reason = new DOMException("Timed out", "TimeoutError");
	const rejection = expect(result).rejects.toMatchObject({ cause: reason });

	await Promise.resolve();
	deadline.abort(reason);

	await rejection;
	expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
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

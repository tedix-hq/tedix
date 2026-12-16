import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { descopeFetch } from "./descope-fetch";

const TEST_URL = "https://identity.example.com/v1/test";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("descopeFetch mutations", () => {
	it("throws a network error once without retrying", async () => {
		const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
		await expect(
			descopeFetch(
				TEST_URL,
				{ method: "POST" },
				{ fetch: fetchMock as unknown as typeof fetch },
			),
		).rejects.toThrow("fetch failed");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe("descopeFetch deadline reads", () => {
	const stalledThenOk = () =>
		vi
			.fn()
			.mockImplementationOnce(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) => {
						init.signal?.addEventListener("abort", () =>
							reject(new DOMException("aborted", "AbortError")),
						);
					}),
			)
			.mockResolvedValue(new Response("ok"));

	it("sends another copy of a stalled read inside the deadline", async () => {
		vi.useFakeTimers();
		const fetchMock = stalledThenOk();
		const pending = descopeFetch(
			TEST_URL,
			{ method: "GET" },
			{
				fetch: fetchMock as unknown as typeof fetch,
				idempotent: true,
				deadline: Date.now() + 2_000,
				timeoutMs: 800,
				minAttemptMs: 500,
			},
		);
		await vi.advanceTimersByTimeAsync(1_200);
		expect(await (await pending).text()).toBe("ok");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("keeps a slow first copy running when its resend stalls too", async () => {
		vi.useFakeTimers();
		const stall = (_url: string, init: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init.signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError")),
				);
			});
		const fetchMock = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) =>
						setTimeout(() => resolve(new Response("slow")), 1_600),
					),
			)
			.mockImplementation(stall);
		const pending = descopeFetch(
			TEST_URL,
			{ method: "GET" },
			{
				fetch: fetchMock as unknown as typeof fetch,
				idempotent: true,
				deadline: Date.now() + 2_000,
				timeoutMs: 700,
				minAttemptMs: 500,
			},
		);
		await vi.advanceTimersByTimeAsync(1_700);
		expect(await (await pending).text()).toBe("slow");
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("sends no copy that would leave less than the floor", async () => {
		vi.useFakeTimers();
		const fetchMock = stalledThenOk();
		const pending = descopeFetch(
			TEST_URL,
			{ method: "GET" },
			{
				fetch: fetchMock as unknown as typeof fetch,
				idempotent: true,
				deadline: Date.now() + 2_000,
				timeoutMs: 1_200,
			},
		);
		const outcome = pending.then(
			() => "resolved",
			(error: Error) => error.message,
		);
		await vi.advanceTimersByTimeAsync(2_100);
		expect(await outcome).toBe("aborted");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

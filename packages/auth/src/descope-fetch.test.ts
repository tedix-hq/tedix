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

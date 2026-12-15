import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
	readToolDefinitionsL2,
	TOOL_DEFINITIONS_BODY_BUDGET_MS,
} from "./aggregate-tool-definitions-cache";
import { CACHE_TIER_BUDGET_MS } from "./lib/step-budget";

// A large definitions body that parses slower than the match budget used to
// count as a failed read, so the request reloaded every tool row from D1.
function slowHit(bodyMs: number) {
	return {
		headers: new Headers({
			"X-Tedix-Tool-Definitions-Cached-At": String(Date.now()),
			"Content-Length": "1048576",
		}),
		body: null,
		json: () =>
			new Promise((resolve) =>
				setTimeout(() => resolve({ app: { slug: "source" } }), bodyMs),
			),
	};
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("serves a body that reads slower than the match budget and names a body timeout", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	const match = vi.fn(async () => slowHit(CACHE_TIER_BUDGET_MS + 500));
	vi.stubGlobal("caches", { default: { match } });

	const slow = readToolDefinitionsL2("key", "source", undefined, {});
	await vi.advanceTimersByTimeAsync(CACHE_TIER_BUDGET_MS + 500);
	await expect(slow).resolves.toEqual({
		payload: { app: { slug: "source" } },
		stale: false,
	});
	expect(error).not.toHaveBeenCalled();

	match.mockImplementationOnce(async () =>
		slowHit(TOOL_DEFINITIONS_BODY_BUDGET_MS + 1),
	);
	const wedged = readToolDefinitionsL2("key", "source", undefined, {});
	await vi.advanceTimersByTimeAsync(TOOL_DEFINITIONS_BODY_BUDGET_MS);
	await expect(wedged).resolves.toBeNull();
	expect(warn).toHaveBeenCalledWith(
		expect.objectContaining({
			event: "aggregate.tool_definitions_read_timeout",
			reason: "body",
			payloadBytes: 1048576,
		}),
	);
	expect(error).not.toHaveBeenCalled();
});

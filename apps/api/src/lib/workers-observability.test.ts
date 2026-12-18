import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	queryWorkersTraceEvidence,
	TELEMETRY_QUERY_TIMEOUT_MS,
} from "./workers-observability";

const env = { CF_ACCOUNT_ID: "acct", CF_OBSERVABILITY_TOKEN: "token" };
const input = { fromMs: 1, toMs: 2, traceIds: ["trace-1"] };

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("queryWorkersTraceEvidence telemetry query", () => {
	it("aborts a hung fetch when the timeout signal fires", async () => {
		const timeout = new AbortController();
		const timeoutSpy = vi
			.spyOn(AbortSignal, "timeout")
			.mockReturnValue(timeout.signal);
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) => {
						init.signal?.addEventListener("abort", () =>
							reject(init.signal?.reason),
						);
					}),
			),
		);

		const pending = queryWorkersTraceEvidence(env, input);
		const assertion = expect(pending).rejects.toBeDefined();
		timeout.abort(new Error("timed out"));
		await assertion;
		expect(timeoutSpy).toHaveBeenCalledWith(TELEMETRY_QUERY_TIMEOUT_MS);
	});

	it.each([200, 502])(
		"reports an HTML response with HTTP %i as a query failure",
		async (status) => {
			vi.stubGlobal(
				"fetch",
				vi.fn().mockResolvedValue(
					new Response("<html>Upstream error</html>", {
						status,
						headers: { "Content-Type": "text/html" },
					}),
				),
			);

			await expect(queryWorkersTraceEvidence(env, input)).rejects.toThrow(
				`Workers Observability query failed (${status})`,
			);
		},
	);

	it.each([200, 400])(
		"includes the first Cloudflare error code for HTTP %i",
		async (status) => {
			vi.stubGlobal(
				"fetch",
				vi
					.fn()
					.mockResolvedValue(
						Response.json(
							{ success: false, errors: [{ code: 1001 }, { code: 1002 }] },
							{ status },
						),
					),
			);

			await expect(queryWorkersTraceEvidence(env, input)).rejects.toThrow(
				`Workers Observability query failed (${status}): Cloudflare error 1001`,
			);
		},
	);
});

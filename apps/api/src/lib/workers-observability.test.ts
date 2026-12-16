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

	it("raises the named error for a non-2xx response without parsing JSON", async () => {
		const json = vi.fn().mockRejectedValue(new SyntaxError("Unexpected token"));
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue({ ok: false, status: 502, json }),
		);

		await expect(queryWorkersTraceEvidence(env, input)).rejects.toThrow(
			"Workers Observability query failed (502)",
		);
		expect(json).not.toHaveBeenCalled();
	});
});

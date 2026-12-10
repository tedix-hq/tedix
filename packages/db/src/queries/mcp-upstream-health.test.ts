import { describe, expect, it } from "vite-plus/test";
import {
	applyUpstreamCall,
	describeUpstreamFailure,
	summarizeUpstreamHealth,
} from "./mcp-upstream-health";

const at = "2026-12-10T10:00:00.000Z";

describe("upstream health", () => {
	it("tells a failing server from a healthy one and keeps the last 50 calls", () => {
		let healthy = null as ReturnType<typeof applyUpstreamCall> | null;
		for (let i = 1; i <= 60; i++)
			healthy = applyUpstreamCall(healthy, { ok: true, latencyMs: i, at });
		let failing = applyUpstreamCall(null, { ok: true, latencyMs: 40, at });
		failing = applyUpstreamCall(failing, {
			ok: false,
			latencyMs: 60,
			at: "2026-12-10T10:05:00.000Z",
			reason: describeUpstreamFailure(502),
		});

		expect(summarizeUpstreamHealth(healthy)).toMatchObject({
			state: "healthy",
			sampleCount: 50,
			medianLatencyMs: 36, // calls 11..60
			lastError: null,
		});
		expect(summarizeUpstreamHealth(failing)).toEqual({
			state: "failing",
			lastSuccessAt: at,
			lastErrorAt: "2026-12-10T10:05:00.000Z",
			lastError: "The server had an internal error",
			medianLatencyMs: 50,
			sampleCount: 2,
		});
		expect(summarizeUpstreamHealth(null).state).toBe("unknown");
		expect(JSON.stringify(failing)).not.toMatch(/token|secret|args/i);
	});
});

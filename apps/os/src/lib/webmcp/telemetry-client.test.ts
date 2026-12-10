import { afterEach, expect, it, vi } from "vite-plus/test";
import type { WebMcpTelemetryBatchV1 } from "./telemetry";
import {
	createWebMcpTelemetryBatcher,
	resetWebMcpTelemetryForTests,
} from "./telemetry-client";

afterEach(() => {
	resetWebMcpTelemetryForTests();
	vi.useRealTimers();
});

it("ships only the allowlisted fields, dropping anything extra", () => {
	vi.useFakeTimers();
	const sent: WebMcpTelemetryBatchV1[] = [];
	const batcher = createWebMcpTelemetryBatcher((body) => {
		sent.push(JSON.parse(body) as WebMcpTelemetryBatchV1);
	});
	batcher.record({
		tool: "list_work_items",
		scope: "work",
		outcome: "ok",
		durationMs: 12,
		invocationId: "5b2f0f9c-7f68-4a3a-9a58-0b6a9a1c2d3e",
		args: { secret: "customer content" },
	} as never);
	batcher.flush();
	expect(Object.keys(sent[0]!.events[0]!).sort()).toEqual([
		"durationMs",
		"invocationId",
		"outcome",
		"scope",
		"tool",
	]);
});

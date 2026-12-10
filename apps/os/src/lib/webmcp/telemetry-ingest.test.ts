import { describe, expect, it } from "vite-plus/test";
import { WEBMCP_TELEMETRY_PATH } from "./telemetry";
import {
	createWebMcpTelemetryIngest,
	type WebMcpTelemetryLogEventV1,
} from "./telemetry-ingest";

const context = { tenant: "acme", deployedSha: "abc123" };

function harness() {
	const logged: WebMcpTelemetryLogEventV1[] = [];
	const ingest = createWebMcpTelemetryIngest({
		now: () => 1_000,
		sink: (event) => {
			logged.push(event);
		},
	});
	return { logged, ingest };
}

function post(body: string): Request {
	return new Request(`https://acme.os.tedix.dev${WEBMCP_TELEMETRY_PATH}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
	});
}

const validEvent = {
	tool: "list_work_items",
	scope: "work",
	outcome: "ok",
	durationMs: 41.7,
};

describe("createWebMcpTelemetryIngest", () => {
	it("drops malformed events, rebuilds survivors, and bounds every field", async () => {
		const { ingest, logged } = harness();
		const batch = {
			schemaVersion: 1,
			events: [
				{ ...validEvent, tool: "t".repeat(4_000), durationMs: 10_000_000 },
				{ tool: "no_outcome", scope: "work", durationMs: 1 },
				{ ...validEvent, outcome: "not_an_outcome" },
				{ ...validEvent, durationMs: Number.NaN },
				"not an object",
				{ ...validEvent, extra: "field is dropped" },
			],
		};
		const response = await ingest.handle(post(JSON.stringify(batch)), context);
		expect(response.status).toBe(204);
		expect(logged).toHaveLength(1);
		expect(logged[0]?.events).toEqual([
			{
				tool: "t".repeat(128),
				scope: "work",
				outcome: "ok",
				durationMs: 600_000,
			},
			{ tool: "list_work_items", scope: "work", outcome: "ok", durationMs: 42 },
		]);
	});
});

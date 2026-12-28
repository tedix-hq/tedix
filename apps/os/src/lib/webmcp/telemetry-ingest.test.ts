import { describe, expect, it, vi } from "vite-plus/test";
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
	it("logs only approved gadget fields on the enabled tenant", async () => {
		const { ingest, logged } = harness();
		const spy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const timing = { category: "sheet", failure: "none", usableMs: 123 };
			const send = (enabled: boolean, category: string) =>
				ingest.handle(
					post(
						JSON.stringify({
							gadgetOpen: {
								...timing,
								category,
								name: "private",
								error: "private",
							},
						}),
					),
					{ ...context, gadgetTiming: enabled },
				);
			await send(false, "sheet");
			await send(true, "private");
			expect(spy).not.toHaveBeenCalled();
			await send(true, "sheet");
			expect(spy.mock.calls).toEqual([
				[expect.stringMatching(/^gadget\.open /)],
			]);
			expect(
				JSON.parse(String(spy.mock.calls[0]?.[0]).slice("gadget.open ".length)),
			).toEqual(timing);
			expect(logged).toEqual([]);
		} finally {
			spy.mockRestore();
		}
	});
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

import { describe, expect, it } from "bun:test";
import { gzipSync } from "node:zlib";
import { startLoopbackOtlpServer } from "./loopback-otlp-server";

const kv = (key: string, value: string | number) => ({
	key,
	value:
		typeof value === "string"
			? { stringValue: value }
			: { intValue: String(value) },
});

describe("OpenTelemetry GenAI & harness OTLP lane telemetry", () => {
	it("authenticates loopback OTLP HTTP/JSON exports and supports gzip", async () => {
		const server = await startLoopbackOtlpServer("fallback-model");
		try {
			const unauth = await fetch(`${server.endpoint}/v1/traces`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(unauth.status).toBe(401);

			const [headerName, headerVal] =
				server.env.OTEL_EXPORTER_OTLP_HEADERS!.split("=");
			const gzBody = gzipSync(
				Buffer.from(
					JSON.stringify({
						resourceMetrics: [
							{
								scopeMetrics: [
									{
										metrics: [
											{
												name: "gen_ai.client.token.usage",
												sum: {
													aggregationTemporality: 1,
													dataPoints: [
														{
															asInt: "30",
															attributes: [
																kv("gen_ai.token.type", "input"),
																kv("gen_ai.request.model", "gpt-6.1-sol"),
															],
														},
														{
															asInt: "200",
															attributes: [
																kv("gen_ai.token.type", "cache_read"),
															],
														},
														{
															asInt: "45",
															attributes: [kv("gen_ai.token.type", "output")],
														},
													],
												},
											},
										],
									},
								],
							},
						],
					}),
				),
			);
			const ok = await fetch(`${server.endpoint}/v1/metrics`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-encoding": "gzip",
					[headerName!]: headerVal!,
				},
				body: gzBody,
			});
			expect(ok.status).toBe(200);
			expect(server.snapshot().usage).toEqual({
				input: 230,
				cached: 200,
				output: 45,
				reasoning: 0,
			});
		} finally {
			await server.close();
		}
	});
});

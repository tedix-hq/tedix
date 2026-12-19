import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createAwsBedrockUsageReader } from "./aws-bedrock-usage";

const reader = () =>
	createAwsBedrockUsageReader({
		accessKeyId: "AKIDEXAMPLE",
		secretAccessKey: "secret",
	});

// Every page carries data and a next token, so the read never ends on its own.
function stubEndlessPages(page: Record<string, unknown>) {
	const fetchMock = vi.fn(
		async () => new Response(JSON.stringify(page), { status: 200 }),
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("AWS usage paging", () => {
	it("fails readUsage instead of returning partial token sums", async () => {
		const fetchMock = stubEndlessPages({
			MetricDataResults: [
				{ Id: "m0_0", Timestamps: [1_700_000_000], Values: [5] },
			],
			NextToken: "more",
		});
		await expect(
			reader().readUsage({
				region: "us-east-1",
				modelIds: ["anthropic.claude"],
				start: new Date("2026-12-01T00:00:00Z"),
				end: new Date("2026-12-02T00:00:00Z"),
				periodSeconds: 3600,
			}),
		).rejects.toThrow(/GetMetricData still had more pages/);
		expect(fetchMock).toHaveBeenCalledTimes(20);
	});

	it("fails listModelIds and readDailyServiceCost when pages remain", async () => {
		stubEndlessPages({
			Metrics: [
				{ Dimensions: [{ Name: "ModelId", Value: "anthropic.claude" }] },
			],
			ResultsByTime: [],
			NextToken: "more",
			NextPageToken: "more",
		});
		await expect(reader().listModelIds("us-east-1")).rejects.toThrow(
			/ListMetrics still had more pages/,
		);
		await expect(
			reader().readDailyServiceCost({
				startDay: "2026-12-01",
				endDay: "2026-12-02",
			}),
		).rejects.toThrow(/GetCostAndUsage still had more pages/);
	});
});

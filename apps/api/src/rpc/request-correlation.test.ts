import { describe, expect, it } from "vite-plus/test";
import { requestCorrelation } from "./request-correlation";

const id = "5eed0006-0000-4000-8000-000000000006";

describe("requestCorrelation", () => {
	it("joins forwarded execution lineage without retaining other headers", () => {
		const headers = new Headers({
			traceparent: `00-${id.replaceAll("-", "")}-0123456789abcdef-01`,
			"X-Tedix-Mcp-Execution-Id": id,
			"X-Tedix-Kernel-Run-Id": id,
			"X-Tedix-Work-Item-Id": id,
			"X-Tedix-Trace-Bundle-Id": id,
			authorization: "Bearer secret",
			cookie: "session=secret",
		});
		expect(requestCorrelation(headers)).toEqual({
			traceId: id,
			mcpExecutionId: id,
			kernelRunId: id,
			workItemId: id,
			traceBundleId: id,
		});
	});
	it("omits missing, malformed and oversized caller-controlled values", () => {
		expect(requestCorrelation(undefined)).toEqual({});
		expect(
			requestCorrelation(
				new Headers({
					traceparent: "Bearer secret",
					"X-Tedix-Mcp-Execution-Id": "a".repeat(5000),
					"X-Tedix-Work-Item-Id": "https://user:password@example.com",
					"X-Tedix-Kernel-Run-Id": id + "," + id,
					"X-Tedix-Trace-Bundle-Id": "secret",
				}),
			),
		).toEqual({});
	});
});

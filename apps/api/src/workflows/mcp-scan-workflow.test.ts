import { describe, expect, it } from "vite-plus/test";
import {
	type BatchResult,
	catalogBaseAppAutoSyncEnabled,
	describeUnhealthyApp,
	summarizeMcpScanCompletion,
} from "./mcp-scan-batches";
import { runMcpScanBatchConcurrently } from "./mcp-scan-concurrency";

describe("runMcpScanBatchConcurrently", () => {
	it("waits for the remaining scan before reporting all failures", async () => {
		const earlyFailure = new Error("early failure");
		const lateFailure = new Error("late failure");
		const remainingScan = Promise.withResolvers<void>();
		let reported = false;
		const batch = runMcpScanBatchConcurrently([0, 1], (item) =>
			item === 0 ? Promise.reject(earlyFailure) : remainingScan.promise,
		).catch((error: unknown) => {
			reported = true;
			return error;
		});

		// Give an early rejection time to propagate while the second scan is pending.
		await new Promise((resolve) => setTimeout(resolve, 0));
		const reportedBeforeLastScan = reported;
		remainingScan.reject(lateFailure);

		const failure = await batch;
		expect(reportedBeforeLastScan).toBe(false);
		expect(failure).toBeInstanceOf(AggregateError);
		expect(failure).toMatchObject({ errors: [earlyFailure, lateFailure] });
	});
});

describe("catalogBaseAppAutoSyncEnabled", () => {
	it("preserves explicit manual sync in object and serialized settings", () => {
		const metadata = { mcpConfig: { autoSync: false } };
		expect(catalogBaseAppAutoSyncEnabled(metadata)).toBe(false);
		expect(catalogBaseAppAutoSyncEnabled(JSON.stringify(metadata))).toBe(false);
	});
});

describe("summarizeMcpScanCompletion", () => {
	it("names unhealthy servers by class without echoing credentialed URLs", () => {
		const batch = (
			unhealthyApps: BatchResult["unhealthyApps"],
		): BatchResult => ({
			batchIndex: 0,
			durationMs: 1,
			checked: unhealthyApps?.length ?? 0,
			healthy: 0,
			unhealthy: unhealthyApps?.length ?? 0,
			blocked: 0,
			errors: [],
			unhealthyApps,
		});
		const leaked = describeUnhealthyApp(
			{ id: "app_http", name: "Acme" },
			{
				errorClass: "unknown",
				errorMessage:
					"Error POSTing to endpoint (HTTP 502) https://mcp.acme.test/?api_key=secret",
			},
		);
		const timeouts = Array.from({ length: 11 }, (_, i) =>
			describeUnhealthyApp(
				{ id: `app_${i}`, name: `Slow ${i}` },
				{ errorClass: "timeout", errorMessage: "timeout" },
			),
		);

		const summary = summarizeMcpScanCompletion([
			batch([leaked]),
			batch(timeouts),
			batch(undefined),
		]);

		expect(summary).toMatchObject({
			event: "mcp_scan.completed",
			scanned: 12,
			unhealthy: 12,
		});
		expect(summary.unhealthyServers).toHaveLength(10);
		expect(summary.unhealthyServers.slice(0, 2)).toEqual([
			{
				id: "app_http",
				name: "Acme",
				failureClass: "http_status",
				httpStatus: 502,
			},
			{ id: "app_0", name: "Slow 0", failureClass: "timeout" },
		]);
		expect(JSON.stringify(summary)).not.toContain("secret");
	});
});

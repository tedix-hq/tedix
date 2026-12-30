import { describe, expect, it, vi } from "vite-plus/test";
import { updateCatalogAppHealthMetrics } from "@tedix/db/queries/catalog/catalog-health-apps";
import { scanApp } from "./mcp-scan-app";
import {
	type BatchResult,
	catalogBaseAppAutoSyncEnabled,
	describeUnhealthyApp,
	processBatch,
	summarizeMcpScanCompletion,
} from "./mcp-scan-batches";
import { runMcpScanBatchConcurrently } from "./mcp-scan-concurrency";
import { clampMcpScanParams } from "./mcp-scan-params";

vi.mock("@tedix/db/core-store/scope", () => ({ coreDb: () => ({}) }));
vi.mock("@tedix/db/queries/catalog/catalog-health-apps", () => ({
	recordCatalogScanFailure: vi.fn(),
	updateCatalogAppHealthMetrics: vi.fn(),
}));
vi.mock("@tedix/db/queries/catalog/health-history", () => ({
	insertCatalogHealthHistory: vi.fn(),
}));
vi.mock("./mcp-scan-app", { spy: true });

describe("processBatch", () => {
	it.each([
		[200, "protocol", "invalid answer"],
		[503, "transport", "unreachable"],
	] as const)(
		"records a safe reason for HTTP %i through the scanner",
		async (httpStatus, errorClass, reason) => {
			vi.stubGlobal(
				"fetch",
				async () =>
					new Response("private response: timeout 403", {
						status: httpStatus,
						headers: { "Content-Type": "text/html" },
					}),
			);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				const batch = await processBatch(
					{} as CloudflareEnv,
					0,
					[
						{
							id: "app_http",
							name: "Acme",
							baseUrl: null,
							mcpEndpointNormalized: "https://mcp.acme.test/mcp",
							toolSource: "upstream_mcp",
						},
					],
					1000,
				);
				expect(batch.errors).toEqual([]);
				expect(updateCatalogAppHealthMetrics).toHaveBeenLastCalledWith(
					expect.anything(),
					"app_http",
					expect.objectContaining({
						errorClass,
						httpStatus,
						scanFailure: reason,
						errorMessage: reason,
					}),
				);
				expect(warn).toHaveBeenCalledWith(`[MCP Scan] Scan result: ${reason}`, {
					appId: "app_http",
					reason,
					httpStatus,
				});
				expect(JSON.stringify([warn.mock.calls, batch])).not.toContain(
					"private response",
				);
			} finally {
				warn.mockRestore();
				vi.unstubAllGlobals();
			}
		},
	);

	it("excludes endpoint URLs from thrown scan errors in logs and step output", async () => {
		const endpoint = "https://mcp.acme.test/mcp?api_key=test-token";
		vi.mocked(scanApp).mockRejectedValueOnce(
			new TypeError(`fetch failed for ${endpoint}`, {
				cause: new Error(`Connection failed for ${endpoint}`),
			}),
		);
		const logError = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const batch = await processBatch(
				{} as CloudflareEnv,
				0,
				[
					{
						id: "app_http",
						name: "Acme",
						baseUrl: null,
						mcpEndpointNormalized: endpoint,
						toolSource: "upstream_mcp",
					},
				],
				1_000,
			);

			expect(batch.errors).toEqual(["App app_http: TypeError"]);
			expect(logError.mock.calls).toEqual([
				[
					"[MCP Scan] App scan failed: unreachable (scan)",
					{
						appId: "app_http",
						reason: "unreachable",
						stage: "scan",
						exception: { type: "TypeError", cause: { type: "Error" } },
					},
				],
			]);
		} finally {
			logError.mockRestore();
		}
	});
});

describe("clampMcpScanParams", () => {
	it("bounds oversized payloads below the step output and timeout limits", () => {
		const ids = Array.from({ length: 500 }, (_, i) => `app_${i}`);
		expect(
			clampMcpScanParams({
				limit: 10_000,
				timeout: 600_000,
				maxAgeHours: 0,
				catalogAppIds: ids,
				catalogAppSlugs: ids,
			}),
		).toEqual({
			limit: 200,
			timeout: 60_000,
			maxAgeHours: 1,
			catalogAppIds: ids.slice(0, 100),
			catalogAppSlugs: ids.slice(0, 100),
		});
		expect(
			clampMcpScanParams({ limit: Number.NaN, timeout: -5 }),
		).toMatchObject({ limit: 25, timeout: 1_000, maxAgeHours: 24 });
	});
});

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
	it("preserves explicit manual sync", () => {
		const metadata = { mcpConfig: { autoSync: false } };
		expect(catalogBaseAppAutoSyncEnabled(metadata)).toBe(false);
	});
});

describe("summarizeMcpScanCompletion", () => {
	it("names unhealthy servers by class without echoing credentialed URLs", () => {
		const batch = (
			unhealthyApps: BatchResult["unhealthyApps"],
		): BatchResult => ({
			batchIndex: 0,
			durationMs: 1,
			checked: unhealthyApps.length,
			healthy: 0,
			unhealthy: unhealthyApps.length,
			blocked: 0,
			errors: [],
			unhealthyApps,
		});
		const failure = {
			errorClass: "transport",
			httpStatus: 502,
			errorMessage: "https://mcp.acme.test/?api_key=secret",
		};
		const upstream = describeUnhealthyApp(
			{ id: "app_http", name: "Acme" },
			failure,
		);
		const timeouts = Array.from({ length: 11 }, (_, i) =>
			describeUnhealthyApp(
				{ id: `app_${i}`, name: `Slow ${i}` },
				{ errorClass: "timeout" },
			),
		);

		const summary = summarizeMcpScanCompletion([
			batch([upstream]),
			batch(timeouts),
			batch([]),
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
				failureClass: "transport",
				httpStatus: 502,
			},
			{ id: "app_0", name: "Slow 0", failureClass: "timeout" },
		]);
		expect(JSON.stringify(summary)).not.toContain("secret");
	});
});

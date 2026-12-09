import { expect, test } from "bun:test";
import { buildQuery, compactRow, usage, wantsHelp } from "./logs";

test("trace and service filters reach Cloudflare together with a bounded window", () => {
	const query = buildQuery(
		[
			"--",
			"--service",
			"example-api",
			"--trace",
			"trace-example",
			"--needle",
			"save",
			"--since",
			"2m",
		],
		180000,
	);
	expect(query.timeframe).toEqual({ from: 60000, to: 180000 });
	expect(query.parameters.filters).toEqual([
		{
			key: "$metadata.service",
			value: "example-api",
			operation: "eq",
			type: "string",
		},
		{
			key: "$metadata.traceId",
			value: "trace-example",
			operation: "eq",
			type: "string",
		},
	]);
	expect(query.parameters.needle).toEqual({ value: "save", isRegex: false });
	expect(() => buildQuery(["--since", "nonsense"])).toThrow();
	expect(() => buildQuery(["--limit", "0"])).toThrow();
});

test("compact rows preserve both timing formats and RPC elapsed messages without source payloads", () => {
	const row = JSON.parse(
		compactRow({
			timestamp: 0,
			source: {
				event: "tedix.api.procedure",
				phase: "exchangeAihClientCredentials",
				status: "started",
				handlerMs: 431,
				total_ms: 300,
				message: "--> POST /rpc/audit/createEvent \u001b[32m200\u001b[0m 113ms",
				messageClass: ["overloaded"],
				body: "private payload",
			},
			$workers: { wallTimeMs: 809, outcome: "canceled" },
			$metadata: { traceId: "example" },
		}),
	);
	expect(row).toMatchObject({
		handlerMs: 431,
		total_ms: 300,
		wallTimeMs: 809,
		workerOutcome: "canceled",
		phase: "exchangeAihClientCredentials",
		status: "started",
		trace: "example",
		message: "--> POST /rpc/audit/createEvent 200 113ms",
		messageClass: ["overloaded"],
	});
	expect(row.body).toBeUndefined();
});

test("compact grant rows retain lookup counts and correlation without identity data", () => {
	const metrics = {
		d1: "primary",
		organizations: 10,
		explicit_target: true,
		snapshot_reads: 1,
		memberships_loaded: 1,
		broad_fallback: false,
	};
	const row = JSON.parse(
		compactRow({
			timestamp: 0,
			source: {
				_tr: "mcp_grant_timing",
				...metrics,
				targetOrganization: "private",
			},
			$metadata: { traceId: "trace-example", requestId: "request-example" },
		}),
	);
	expect(row).toMatchObject({
		...metrics,
		event: "mcp_grant_timing",
		trace: "trace-example",
		request: "request-example",
	});
	expect(row.targetOrganization).toBeUndefined();
});

test("procedure failures keep the error name, safe message, oRPC code and cause chain", () => {
	const row = JSON.parse(
		compactRow({
			timestamp: 0,
			source: {
				event: "tedix.api.procedure",
				status: "error",
				procedure: "workItems.startAttempt",
				name: "DrizzleQueryError",
				errorMessage: 'column "landed_at" does not exist',
				code: "INTERNAL_SERVER_ERROR",
				message: { chars: 1016, bytes: 1016, sha256: "53bd75fad470490b" },
				causeChain: [{ sqlState: "42703", missingObject: { kind: "column" } }],
			},
		}),
	);
	expect(row).toMatchObject({
		errorName: "DrizzleQueryError",
		errorMessage: 'column "landed_at" does not exist',
		code: "INTERNAL_SERVER_ERROR",
		messageChars: 1016,
		causeChain: [{ sqlState: "42703", missingObject: { kind: "column" } }],
	});
	expect(row.message).toBeUndefined();
});

test("call-cost retention logs keep fields that join scan and settlement receipts", () => {
	const receipt = {
		event: "d1.retention.call_cost_settlement",
		runId: "cron-1",
		observationId: "observation-1",
		phase: "before",
		scannedRows: 500,
		coverageComplete: false,
		scanAfterSha256: null,
		nextCursorSha256: "a".repeat(64),
		rows: [{ organization: "org-digest", identity: "row-digest" }],
	};
	expect(
		JSON.parse(compactRow({ timestamp: 0, source: receipt })),
	).toMatchObject(receipt);
});

test("--help prints usage and exits 0 without querying", () => {
	expect(wantsHelp(["--", "--help"])).toBe(true);
	expect(wantsHelp(["-h"])).toBe(true);
	expect(wantsHelp(["--service", "x"])).toBe(false);
	for (const flag of [
		"--service",
		"--needle",
		"--gateway",
		"--trace",
		"--since",
		"--until",
		"--limit",
	])
		expect(usage).toContain(flag);
	const run = Bun.spawnSync(
		[process.execPath, "scripts/dev/logs.ts", "--help"],
		{
			env: { ...process.env, PATH: "/nonexistent" },
		},
	);
	expect(run.exitCode).toBe(0);
	expect(run.stdout.toString()).toContain("Usage:");
});

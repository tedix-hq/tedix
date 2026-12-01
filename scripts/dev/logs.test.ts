import { expect, test } from "bun:test";
import { buildQuery, compactRow } from "./logs";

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

import { expect, test } from "bun:test";
import { workerLogRow } from "@tedix/api-contract/utils/worker-log-row";
import {
	buildQuery,
	filterGatewayEvents,
	usage,
	wantsHelp,
} from "./logs-query.ts";

const compactRow = (...args: Parameters<typeof workerLogRow>) =>
	JSON.stringify(workerLogRow(...args));

test("client reports expose only reviewed labels, even with an attached Worker error", () => {
	const source = {
		event: "os.client-error",
		message: "private message",
		tenant: "private tenant",
		reportedUserId: "private user",
		deployedSha: "a".repeat(40),
		report: {
			exception: { type: "TypeError", message: "private text" },
			pageLocation:
				"https://private.example/work/items/private?private#private",
			failureSite: "os.route-boundary",
		},
	};
	const row = () =>
		JSON.parse(
			compactRow(
				{ timestamp: 0, source },
				{
					errorName: "private",
					errorMessage: "private",
				},
			),
		);
	expect(row()).toEqual({
		time: new Date(0).toISOString(),
		event: source.event,
		deployedSha: source.deployedSha,
		route: "/work/items/:id",
		component: "os.route-boundary",
		errorName: "TypeError",
	});
	source.deployedSha =
		source.report.exception.type =
		source.report.failureSite =
			"private";
	source.report.pageLocation = "https://example.test/private";
	expect(Object.values(row())).not.toContain("private");
	expect(row()).toMatchObject({
		route: "unknown",
		component: "unknown",
		errorName: "unknown",
		deployedSha: "unknown",
	});
});

test("searches help-like option values while standalone help never queries", () => {
	for (const help of ["--help", "-h"]) {
		for (const args of [
			["--needle", help],
			["--", "--needle", help],
			[`--needle=${help}`],
		]) {
			expect(wantsHelp(args)).toBe(false);
			expect(buildQuery(args).query.parameters.needle).toEqual({
				value: help,
				isRegex: false,
			});
		}
		expect(wantsHelp(["--service", help])).toBe(false);
		expect(buildQuery(["--service", help]).service).toBe(help);
		for (const args of [
			[help],
			[help, "--needle", "complete"],
			["--needle", "complete", help],
			["--needle", help, help],
		]) {
			expect(wantsHelp(args)).toBe(true);
			const child = Bun.spawnSync(
				[process.execPath, "scripts/dev/logs.ts", ...args],
				{
					env: { ...process.env, PATH: "" },
				},
			);
			expect(child.exitCode).toBe(0);
			expect(child.stdout.toString().trim()).toBe(usage);
			expect(child.stderr.toString()).toBe("");
		}
	}
	for (const args of [["--needle"], ["--needle", "--gateway"]]) {
		expect(wantsHelp(args)).toBe(false);
		expect(() => buildQuery(args)).toThrow(/--needle/);
	}
});

test("keeps safe context source failure diagnostics in compact logs", () => {
	const source = {
		component: "tedi-runtime-context",
		event: "tedi.context.source_failed",
		source: "memory_recall",
		operation: "query",
		exception: { type: "Error", cause: { type: "TypeError" } },
		messageClass: ["timed out"],
	};
	const row = JSON.parse(compactRow({ source, timestamp: 0 }));
	expect(row).toMatchObject({
		event: "tedi.context.source_failed",
		source: "memory_recall",
		operation: "query",
		exceptionType: "Error",
		messageClass: ["timed out"],
	});
	expect(row).not.toHaveProperty("exception");
});

test("keeps the method, path, and status on API warnings without response metadata", () => {
	const source = {
		event: "tedix.api.error",
		message: "[API] request failed",
		method: "POST",
		path: "/rpc/work/get",
		httpStatus: 403,
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("filters slow events before the telemetry result limit", () => {
	const { query } = buildQuery(["--min-duration-ms", "3000", "--limit", "1"]);
	expect(query.parameters.filters).toContainEqual({
		key: "durationMs",
		value: 3000,
		operation: "gte",
		type: "number",
	});
	expect(() => buildQuery(["--min-duration-ms", "NaN"])).toThrow(/positive/);
});

test("keeps the MCP failure route and grant path on console events", () => {
	const source = {
		event: "tedix.mcp.error",
		message: "[MCP] request failed",
		httpStatus: 503,
		method: "POST",
		route: "/mcp",
		mcpMethod: "tools/call",
		grantReason: "grant_check_timeout",
		grantPath: "cache_expired",
		toolName: "work_get",
	};
	const { toolName, ...fields } = source;
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject({
		...fields,
		tool: toolName,
	});
});

test("keeps only the four approved refusal diagnostics in compact logs", () => {
	const source = {
		event: "work_interaction.refused",
		level: "warn",
		procedure: "workInteractions.respond",
		message: "[workInteractions] refused",
		callerType: "external_agent",
		reason: "Cannot respond to request <id>",
		callerRelation: "none",
		idSource: "other_work",
		authType: "apikey",
		requestAgeMinutes: 12,
		workItemId: "example-work-id",
		requestId: "example-request-id",
		body: { response: "example response" },
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toEqual({
		time: "1970-01-01T00:00:00.000Z",
		event: "work_interaction.refused",
		level: "warn",
		procedure: "workInteractions.respond",
		message: "[workInteractions] refused",
		callerType: "external_agent",
		reason: "Cannot respond to request <id>",
		callerRelation: "none",
		idSource: "other_work",
	});
});

test("keeps page counts on wake console messages and identifies individual receipts", () => {
	const counts = {
		deferred: 0,
		runStateUnavailable: 1,
		budgetExhausted: 0,
		windowsProcessed: 1,
	};
	const receipt = {
		message: "commitment.wake.receipt",
		id: "wake-example",
		dueAt: "2026-12-15T05:30:00.000Z",
		outcome: "ack",
		...counts,
	};
	const catchup = {
		message: "commitment.wake.catchup",
		scheduledTime: Date.parse(receipt.dueAt),
		...counts,
	};
	for (const source of [receipt, catchup]) {
		expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
			source,
		);
	}
});

test("keeps claims audit fields without copying token values", () => {
	const audit = {
		event: "auth.claims_audit",
		surface: "api",
		expectedAudiences: ["api"],
		expectedIssuer: "example-project",
		actualIssuer: "other-project",
		wouldRejectAudience: false,
		wouldRejectIssuer: true,
		wouldReject: true,
		passedOnlyViaProjectId: false,
		missingAudienceClaim: true,
	};
	const source = { ...audit, token: "fixture-token" };
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toEqual({
		time: new Date(0).toISOString(),
		...audit,
		actualAudiences: [],
	});
});

test("names the step and resource of a timed-out upstream attempt", () => {
	const source = {
		event: "attempt_timeout",
		step: "resolve_app",
		resourceKey: "mcp-subdomain:example",
		attempt: 1,
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the reason on blocked ledger deliveries without tenant ids", () => {
	const source = {
		_tr: "ledger_delivery_blocked",
		reason: "marker_storage_unavailable",
		runId: "run-example",
		tediId: "tedi-example",
	};
	const row = JSON.parse(compactRow({ source, timestamp: 0 }));
	expect(row).toMatchObject({
		event: "ledger_delivery_blocked",
		reason: "marker_storage_unavailable",
	});
	expect(row).not.toHaveProperty("tediId");
});

test("keeps decision graph fallback statuses and reasons in compact logs", () => {
	const source = {
		message: "[decision-graph] graph read failed; using D1 only",
		reach: "rejected",
		communities: "fulfilled",
		reason: ["decision graph read timed out"],
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("shows the workspace turn failure class and stage without the raw error", () => {
	const source = {
		event: "workspace.turn_failed",
		traceId: "turn-1",
		reason: "other",
		stage: "model_turn",
		cause: "private tool output",
	};
	const row = JSON.parse(compactRow({ source, timestamp: 0 }));
	expect(row).toMatchObject({
		event: source.event,
		turnId: "turn-1",
		reason: "other",
		stage: "model_turn",
	});
	expect(JSON.stringify(row)).not.toContain(source.cause);
});

test("uses the thrown error as the title for Worker exceptions", () => {
	const resetMessage =
		"Durable Object's isolate exceeded its memory limit and was reset.";
	const row = JSON.parse(
		compactRow(
			{
				source: {
					message:
						"Sun Dec 13 2026 17:27:26 GMT+0000 (Coordinated Universal Time)",
				},
				timestamp: 0,
				$workers: { outcome: "exception" },
			},
			{ errorName: "Error", errorMessage: resetMessage },
		),
	);
	expect(row.message).toBe(resetMessage);
	expect(row.errorMessage).toBe(resetMessage);
});

test("narrows the gateway results by case-insensitive literal text", () => {
	const { query, gatewayText } = buildQuery([
		"--gateway",
		"--needle",
		"accepted [ok]",
	]);
	expect(query.parameters.needle).toEqual({
		isRegex: true,
		value: expect.stringContaining("mcp_grant_timing"),
	});

	const accepted = {
		source: { _tr: "mcp_grant_timing", status: "Accepted [OK]" },
	};
	const other = { source: { _tr: "mcp_grant_timing", status: "accepted o" } };
	expect(filterGatewayEvents([accepted, other], gatewayText)).toEqual([
		accepted,
	]);
});

test("keeps the reason and exception type on skill ranking failures", () => {
	const source = {
		event: "jev.skill_ranking_failed",
		level: "warn",
		reason: "timeout",
		exception: { type: "Error", cause: { type: "Error" } },
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject({
		event: "jev.skill_ranking_failed",
		reason: "timeout",
		exception: { type: "Error", cause: { type: "Error" } },
	});
});

test("keeps per-block durations on context addenda", () => {
	const addenda = {
		event: "tedi.context.addenda",
		durationMs: 10229,
		blocks: [
			{ name: "brainDigest", status: "empty", durationMs: 0 },
			{ name: "retrievedSkills", status: "empty", durationMs: 10058 },
		],
	};
	expect(
		JSON.parse(compactRow({ source: addenda, timestamp: 0 })),
	).toMatchObject({ blocks: ["brainDigest:0", "retrievedSkills:10058"] });
});

test("keeps the error class and HTTP status on Cloudflare usage refresh failures", () => {
	const source = {
		message: "Cloudflare usage refresh failed",
		level: "warn",
		errorClass: "CloudflareBillableUsageError",
		status: 403,
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the failed step and cause on commitment wake failures", () => {
	const source = {
		message: "commitment.wake.failed",
		level: "warn",
		step: "dispatch",
		failures: 2,
		cause: { type: "DrizzleQueryError", cause: { type: "Error" } },
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the record, exception and classification on change record retries", () => {
	const source = {
		event: "gateway_change_record_queue.retry",
		level: "warn",
		changeRecordId: "b8d8d765-5bd2-4074-a47f-24b924663c24",
		deliveryAttempt: 1,
		consumerRevision: "abc@def",
		exception: { type: "Error" },
		messageClass: ["reset because its code was updated"],
		causeChain: [{ messageClass: ["overloaded"] }],
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the exception topology on App Catalog Sync failures", () => {
	const source = {
		message: "[App Catalog Sync] Vector page 20600 failed after retries",
		level: "error",
		exception: { type: "Error", cause: { type: "UnknownThrown" } },
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the server and error on MCP sync connect failures", () => {
	const source = {
		event: "mcp_client.sync_connect_failed",
		level: "warn",
		serverId: "tedix",
		errorName: "SdkError",
		elapsedMs: 10000,
		connectTimeoutMs: 10000,
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
});

test("keeps the error and message class on MCP failure events", () => {
	const source = {
		component: "mcp.resolution",
		event: "resolution.app_lookup_failed",
		outcome: "unavailable",
		errorClass: "TypeError",
		messageClass: "fetch failed",
		exception: { type: "Error", message: "Content omitted" },
	};
	const row = JSON.parse(compactRow({ source, timestamp: 0 }));
	expect(row).toMatchObject({
		event: "resolution.app_lookup_failed",
		errorClass: "TypeError",
		messageClass: "fetch failed",
	});
	expect(row).not.toHaveProperty("exception");
});

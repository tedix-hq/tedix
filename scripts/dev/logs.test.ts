import { expect, test } from "bun:test";
import { compactRow } from "./logs-compact.ts";
import { buildQuery, filterGatewayEvents } from "./logs-query.ts";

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

test("keeps JWT failure reason and client label in compact logs", () => {
	const source = {
		event: "jwt.validation_failed",
		reason: "expired",
		client: "machine-tools",
		cliVersion: "1.2.3+abcdef012",
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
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

test("keeps the step name so cache budget errors can be counted by step", () => {
	const source = {
		event: "step_budget.exceeded",
		step: "skill_summary_l2_read",
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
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

test("keeps the specific budget name on facet stop events", () => {
	const source = {
		event: "tedi.facet.budget_stopped",
		surface: "conversation",
		reason: "delegation_budget",
		budgetName: "delegation_tool_calls",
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

test("keeps the organization and byte count for skill cache measurements", () => {
	const source = {
		event: "skill_cache.payload_measured",
		organizationId: "org-example",
		appCount: 51,
		payloadBytes: 4301,
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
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

test("keeps decision card face failure and retry diagnostics", () => {
	const source = {
		event: "decision_card_face.generation_failed",
		reason: "invalid_copy:body",
		checks: ["invalid_copy:face_word_limit", "invalid_copy:body"],
		cardType: "question",
		model: "fixture/writer",
		promptChars: 4200,
		fingerprint: "f".repeat(64),
		generationAttempt: 2,
	};
	expect(JSON.parse(compactRow({ source, timestamp: 0 }))).toMatchObject(
		source,
	);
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

test("keeps per-block durations on context addenda and the wait on ranking failures", () => {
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
	const invalid = {
		event: "jev.skill_ranking_invalid",
		reason: "invalid_id_list",
		returned: 1,
		expected: 6,
		elapsedMs: 900,
	};
	expect(
		JSON.parse(compactRow({ source: invalid, timestamp: 0 })),
	).toMatchObject(invalid);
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

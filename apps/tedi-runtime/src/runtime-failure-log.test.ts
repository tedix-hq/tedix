import assert from "node:assert/strict";
import type {
	ReportInfo,
	TaskId,
	ConversationId,
} from "@earendil-works/pi-durable";
import {
	logTediConversationTurnFailure,
	logTediFinalReportFailure,
	logTediFacetBillingBudgetStop,
	logTediFacetBudgetStop,
	logTediProxiedToolFailure,
	logTediPiReport,
	logTediRuntimeDiagnostic,
	logTediRuntimeFailure,
	logTediRuntimeState,
	runtimeFailureType,
} from "./runtime-failure-log";

const privateText = "prompt memory skill credential and user content";
const failure = Object.assign(
	new Error(privateText, { cause: new TypeError(privateText) }),
	{ retryable: true },
);
failure.name = `Private ${privateText}`;

const warnings: unknown[][] = [];
const errors: unknown[][] = [];
const originalWarn = console.warn;
const originalError = console.error;
console.warn = (...args: unknown[]) => warnings.push(args);
console.error = (...args: unknown[]) => errors.push(args);
try {
	logTediRuntimeFailure("tedi.runtime.websocket_error", failure);
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.runtime.websocket_error",
			retryable: true,
			exception: { type: "UnknownThrown", cause: { type: "TypeError" } },
		},
	]);

	logTediRuntimeFailure(
		"tedi.runtime.agent_error",
		new TypeError(privateText, {
			cause: new Error(`timed out: ${privateText}`),
		}),
	);
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.runtime.agent_error",
			errorName: "TypeError",
			messageClass: ["timed out"],
			exception: { type: "TypeError", cause: { type: "Error" } },
		},
	]);
	logTediRuntimeFailure("tedi.runtime.agent_error", failure);
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.runtime.agent_error",
			errorName: "UnknownThrown",
			messageClass: ["unclassified"],
			exception: { type: "UnknownThrown", cause: { type: "TypeError" } },
		},
	]);

	logTediRuntimeFailure(
		"tedi.runtime.agent_error",
		new Error("Compaction already dispatched; reconciliation required"),
	);
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.runtime.agent_error",
			errorName: "Error",
			messageClass: ["Compaction already dispatched; reconciliation required"],
			exception: { type: "Error" },
		},
	]);

	logTediConversationTurnFailure(
		new Error(`${privateText}: context_length_exceeded`, {
			cause: new Error(`no such column: ${privateText}`),
		}),
		"run_turn",
		"error",
	);
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.conversation_turn_failed",
			errorName: "Error",
			stage: "run_turn",
			exception: { type: "Error", cause: { type: "Error" } },
			messageClass: ["context_length_exceeded", "no such column"],
		},
	]);

	const billing = new Error(
		`Inference blocked by billing policy: ${privateText}`,
	);
	billing.name = "BillingAdmissionError";
	const accounting = new Error(billing.message, { cause: billing });
	accounting.name = "PiAccountingError";
	logTediConversationTurnFailure(accounting, "run_turn", "error");
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.conversation_turn_failed",
			errorName: "PiAccountingError",
			stage: "run_turn",
			exception: { type: "UnknownThrown", cause: { type: "UnknownThrown" } },
			messageClass: ["Inference blocked by billing policy"],
			exceptionNames: ["PiAccountingError", "BillingAdmissionError"],
		},
	]);

	logTediFinalReportFailure("failed", privateText);
	const finalReport = errors.pop()?.[0] as Record<string, unknown>;
	assert.equal(finalReport.event, "tedi.pi.final_report_failed");
	assert.equal(finalReport.submissionStatus, "failed");
	assert.ok(finalReport.exception);
	assert.ok(!JSON.stringify(finalReport).includes(privateText));

	logTediConversationTurnFailure(failure, "open_facet", "warn");
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.conversation_turn_failed",
			errorName: "UnknownThrown",
			stage: "open_facet",
			exception: { type: "UnknownThrown", cause: { type: "TypeError" } },
		},
	]);

	const untrustedFlag = Object.assign(new Error(privateText), {
		retryable: privateText,
	});
	logTediRuntimeFailure("tedi.runtime.websocket_error", untrustedFlag);
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.runtime.websocket_error",
			exception: { type: "Error" },
		},
	]);
	const hostileFlag = new Error(privateText);
	Object.defineProperty(hostileFlag, "retryable", {
		get: () => {
			throw new Error(privateText);
		},
	});
	logTediRuntimeFailure("tedi.runtime.websocket_error", hostileFlag);
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.runtime.websocket_error",
			exception: { type: "Error" },
		},
	]);

	logTediRuntimeFailure(
		"tedi.runtime.accounting_completion_denied",
		failure,
		"error",
	);
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.runtime.accounting_completion_denied",
			exception: { type: "UnknownThrown", cause: { type: "TypeError" } },
		},
	]);
	logTediRuntimeFailure("tedi.facet.judge_turn_failed", failure, "error");
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.judge_turn_failed",
			exception: { type: "UnknownThrown", cause: { type: "TypeError" } },
		},
	]);
	assert.equal(runtimeFailureType(failure), "UnknownThrown");
	logTediRuntimeFailure("tedi.workstation.repo_clone_failed", failure);
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.workstation.repo_clone_failed",
			exception: { type: "UnknownThrown", cause: { type: "TypeError" } },
		},
	]);
	logTediRuntimeFailure(
		"tedi.codemode.event_projection_failed",
		failure,
		"error",
	);
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.codemode.event_projection_failed",
			exception: { type: "UnknownThrown", cause: { type: "TypeError" } },
		},
	]);
	logTediRuntimeState("tedi.computer.wake_context_unavailable", "error");
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.computer.wake_context_unavailable",
		},
	]);
	class UpstreamToolError extends Error {}
	logTediProxiedToolFailure(
		"browser_markdown",
		Object.assign(new UpstreamToolError(privateText), {
			name: `Private ${privateText}`,
			cause: Object.assign(new Error("timed out"), { status: 504 }),
		}),
	);
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.proxied_tool_failed",
			tool: "browser_markdown",
			errorName: "UpstreamToolError",
			status: 504,
			exception: { type: "UnknownThrown", cause: { type: "Error" } },
			messageClass: ["timed out"],
		},
	]);
	const origin = { trigger: "schedule", tediRef: "0a1b2c3d" } as const;
	logTediFacetBudgetStop(
		"sse",
		"delegation_budget",
		"delegation_tool_calls",
		origin,
	);
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.budget_stopped",
			surface: "sse",
			reason: "delegation_budget",
			budgetName: "delegation_tool_calls",
			trigger: "schedule",
			tediRef: "0a1b2c3d",
		},
	]);
	logTediFacetBillingBudgetStop("sse", "monthly_credit_limit_reached", origin);
	assert.equal(errors.length, 0);
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.budget_stopped",
			surface: "sse",
			reason: "billing_policy_denied",
			budgetName: "monthly_credit_limit_reached",
			trigger: "schedule",
			tediRef: "0a1b2c3d",
		},
	]);
	logTediFacetBillingBudgetStop("sse", "provider_key_unavailable", origin);
	assert.equal(errors.length, 0);
	assert.equal(warnings.length, 0);
	logTediRuntimeDiagnostic("tedi.runtime.turn_mirror_unavailable");
	assert.deepEqual(JSON.parse(warnings.pop()?.[0] as string), {
		_tr: "mirror_skipped",
		component: "tedi-runtime",
		event: "tedi.runtime.turn_mirror_unavailable",
		reason: "no_platform_client",
	});
	logTediRuntimeDiagnostic(
		"tedi.runtime.failed_turn_mirror_unavailable",
		"error",
	);
	assert.deepEqual(JSON.parse(errors.pop()?.[0] as string), {
		_tr: "mirror_skipped",
		component: "tedi-runtime",
		event: "tedi.runtime.failed_turn_mirror_unavailable",
		reason: "no_platform_client",
	});
	const task = {
		id: 41 as TaskId,
		conversationId: 7 as ConversationId,
		kind: privateText,
	};
	const reports: ReportInfo[] = [
		{ kind: "storage_failed" },
		{ kind: "task_faulted", task, reason: "threw", extension: privateText },
		{
			kind: "task_interrupted",
			task,
			reason: "interrupted",
			restarts: 3,
			extension: privateText,
		},
		{ kind: "migration_failed", task, extension: privateText },
		{ kind: "task_outdated", task, reason: "missing_task" },
		{ kind: "task_error", task },
		{
			kind: "extension_error",
			extension: privateText,
			conversationId: task.conversationId,
		},
		{ kind: "host_error", callback: "settings", task },
		{ kind: "listener_error" },
	];
	for (const report of reports) {
		logTediPiReport({ ...report, error: failure });
		const fields = errors.pop()?.[0] as Record<string, unknown>;
		assert.equal(fields.event, "tedi.pi.report");
		assert.equal(fields.reportType, report.kind);
		assert.deepEqual(fields.exception, {
			type: "UnknownThrown",
			cause: { type: "TypeError" },
		});
		if (report.kind === "host_error") {
			assert.equal(fields.callback, "settings");
			assert.equal(fields.errorMessage, privateText);
		} else {
			assert.ok(!JSON.stringify(fields).includes(privateText));
		}
		if ("task" in report && report.task) {
			assert.equal(fields.taskId, task.id);
			assert.equal(fields.conversationId, task.conversationId);
		}
		if ("reason" in report) assert.equal(fields.reason, report.reason);
	}
	logTediPiReport({
		kind: "task_faulted",
		task,
		reason: "threw",
		error: Object.assign(new Error(privateText), {
			code: privateText,
			cause: { code: "42703", message: privateText },
		}),
	});
	const databaseReport = errors.pop()?.[0] as Record<string, unknown>;
	assert.equal(databaseReport.sqlState, "42703");
	assert.ok(!JSON.stringify(databaseReport).includes(privateText));
	logTediPiReport({
		kind: "host_error",
		callback: "settings",
		error: new Error("x".repeat(2000)),
	});
	assert.equal(
		(errors.pop()?.[0] as { errorMessage: string }).errorMessage.length,
		1024,
	);
	console.error = () => {
		throw new Error(privateText);
	};
	assert.doesNotThrow(() =>
		logTediPiReport({ kind: "storage_failed", error: failure }),
	);
	const unavailable = warnings.pop();
	assert.ok(JSON.stringify(unavailable).includes("telemetry.write_failed"));
	assert.ok(!JSON.stringify(unavailable).includes(privateText));
	console.error = () => Promise.reject(new Error(privateText));
	logTediPiReport({ kind: "listener_error", error: failure });
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(warnings.length, 0);
	assert.equal(errors.length, 0);
} finally {
	console.warn = originalWarn;
	console.error = originalError;
}

import assert from "node:assert/strict";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import {
	logTediFacetBillingBudgetStop,
	logTediFacetBudgetStop,
} from "./facet-budget-log";
import {
	logTediConversationTurnFailure,
	logTediProxiedToolFailure,
} from "./facet-failure-log";
import { logTediFinalReportFailure, logTediPiReport } from "./pi-report-log";
import { runtimeFailureType } from "./runtime-failure-classification";
import {
	logTediRuntimeDiagnostic,
	logTediRuntimeFailure,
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

	logTediConversationTurnFailure(
		new Error(`${privateText}: context_length_exceeded`, {
			cause: Object.assign(new Error(`no such column: ${privateText}`), {
				status: 503,
			}),
		}),
		"run_turn",
		99_777,
	);
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.conversation_turn_failed",
			errorName: "Error",
			stage: "run_turn",
			reason: "execution_failed",
			wallMs: 99_777,
			status: 503,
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
	logTediConversationTurnFailure(accounting, "run_turn", 12);
	assert.deepEqual(errors.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.conversation_turn_failed",
			errorName: "PiAccountingError",
			stage: "run_turn",
			reason: "execution_failed",
			wallMs: 12,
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
	assert.equal(finalReport.errorMessage, undefined);
	assert.ok(!JSON.stringify(finalReport).includes(privateText));

	logTediFinalReportFailure(
		"failed",
		`Network connection lost: ${privateText}`,
	);
	const textReport = errors.pop()?.[0] as Record<string, unknown>;
	assert.equal(textReport.errorMessage, "Network connection lost");
	assert.ok(!JSON.stringify(textReport).includes(privateText));

	logTediFinalReportFailure(
		"failed",
		new Error(privateText, {
			cause: Object.assign(new TypeError(`no such column: ${privateText}`), {
				code: "42703",
				detail: privateText,
			}),
		}),
	);
	const wrappedReport = errors.pop()?.[0] as Record<string, unknown>;
	assert.equal(wrappedReport.errorMessage, "no such column");
	assert.equal(wrappedReport.sqlState, "42703");
	assert.deepEqual(wrappedReport.exception, {
		type: "Error",
		cause: { type: "TypeError" },
	});
	assert.ok(!JSON.stringify(wrappedReport).includes(privateText));

	const untrustedFlag = Object.assign(new Error(privateText), {
		retryable: privateText,
	});
	const hostileFlag = new Error(privateText);
	Object.defineProperty(hostileFlag, "retryable", {
		get: () => {
			throw new Error(privateText);
		},
	});
	for (const error of [untrustedFlag, hostileFlag]) {
		logTediRuntimeFailure("tedi.runtime.websocket_error", error);
		assert.deepEqual(warnings.pop(), [
			{
				component: "tedi-runtime",
				event: "tedi.runtime.websocket_error",
				exception: { type: "Error" },
			},
		]);
	}

	assert.equal(runtimeFailureType(failure), "UnknownThrown");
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
	logTediFacetBudgetStop(
		"conversation",
		"step_ceiling",
		"step_ceiling",
		origin,
	);
	assert.equal(errors.length, 0);
	assert.deepEqual(warnings.pop(), [
		{
			component: "tedi-runtime",
			event: "tedi.facet.budget_stopped",
			surface: "conversation",
			reason: "step_ceiling",
			budgetName: "step_ceiling",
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
	const task = {
		id: 41 as TaskId,
		conversationId: 7 as ConversationId,
		kind: privateText,
	};
	logTediPiReport({
		kind: "task_faulted",
		task,
		reason: "threw",
		extension: privateText,
		error: Object.assign(new Error(privateText), {
			code: privateText,
			cause: Object.assign(new TypeError(privateText), { code: "42703" }),
		}),
	});
	const databaseReport = errors.pop()?.[0] as Record<string, unknown>;
	assert.equal(databaseReport.event, "tedi.pi.report");
	assert.equal(databaseReport.reportType, "task_faulted");
	assert.equal(databaseReport.taskId, 41);
	assert.equal(databaseReport.conversationId, 7);
	assert.equal(databaseReport.reason, "threw");
	assert.equal(databaseReport.sqlState, "42703");
	assert.deepEqual(databaseReport.exception, {
		type: "Error",
		cause: { type: "TypeError" },
	});
	assert.ok(!JSON.stringify(databaseReport).includes(privateText));

	logTediPiReport({
		kind: "extension_error",
		extension: privateText,
		conversationId: task.conversationId,
		error: failure,
	});
	const extensionReport = errors.pop()?.[0] as Record<string, unknown>;
	assert.equal(extensionReport.conversationId, 7);
	assert.ok(!JSON.stringify(extensionReport).includes(privateText));

	const retainedMessage = "settings failed: ".padEnd(1024, "x");
	logTediPiReport({
		kind: "host_error",
		callback: "settings",
		error: new Error(retainedMessage + privateText),
	});
	const hostReport = errors.pop()?.[0] as Record<string, unknown>;
	assert.equal(hostReport.callback, "settings");
	assert.equal(hostReport.errorMessage, retainedMessage);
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

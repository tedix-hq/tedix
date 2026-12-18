import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { serializeException } from "@tedix/worker-kit/logger";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import type { Report, ReportInfo } from "@earendil-works/pi-durable";
import type { RuntimeEntitlementDenialCode } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { FacetBudgetStopReason } from "./conversation-facet";
import type { FacetBudgetName } from "./facet-turn-stop";
import type { ParentMaintenanceTask } from "./pi-parent-maintenance";
import type { TurnTriggerKind } from "./turn-trigger";

type RuntimeFailureEvent =
	| "tedi.runtime.websocket_error"
	| "tedi.runtime.agent_error"
	| "tedi.runtime.acp_stream_error"
	| "tedi.runtime.repo_commit_drain_failed"
	| "tedi.runtime.codemode_drain_failed"
	| "tedi.runtime.accounting_completion_denied"
	| "tedi.runtime.step_telemetry_failed"
	| "tedi.runtime.chat_error_mirror_failed"
	| "tedi.runtime.failed_turn_mirror_failed"
	| "tedi.runtime.empty_turn_mirror_failed"
	| "tedi.runtime.ledger_mirror_queue_failed"
	| "tedi.runtime.recovery_mirror_failed"
	| "tedi.runtime.alarm_telemetry_failed"
	| "tedi.runtime.maintenance_effect_failed"
	| "tedi.runtime.recovery_telemetry_failed"
	| "tedi.runtime.startup_recovery_failed"
	| "tedi.runtime.workflow_terminal_mirror_failed"
	| "tedi.runtime.mcp_failed_turn_mirror_failed"
	| "tedi.runtime.mcp_ledger_mirror_queue_failed"
	| "tedi.runtime.voice_ledger_mirror_queue_failed"
	| "tedi.runtime.workflow_ledger_mirror_failed"
	| "tedi.runtime.workflow_learning_failed"
	| "tedi.runtime.workflow_dispatch_record_failed"
	| "tedi.runtime.workflow_watchdog_schedule_failed"
	| "tedi.runtime.compaction_failed"
	| "tedi.runtime.compaction_reconciliation_required"
	| "tedi.runtime.compaction_ledger_emit_failed"
	| "tedi.runtime.compaction_queue_failed"
	| "tedi.runtime.stream_ledger_mirror_queue_failed"
	| "tedi.runtime.stream_postdone_effects_failed"
	| "tedi.runtime.stream_turn_failed"
	| "tedi.runtime.turn_mirror_failed"
	| "tedi.runtime.failed_turn_ledger_write_failed"
	| "tedi.runtime.email_ledger_mirror_queue_failed"
	| "tedi.runtime.email_parse_failed"
	| "tedi.runtime.artifact_contribution_receipt_failed"
	| "tedi.facet.judge_turn_failed"
	| "tedi.facet.synthesis_turn_failed"
	| "tedi.facet.conversation_turn_failed"
	| "tedi.pi.report"
	| "tedi.pi.final_report_failed"
	| "tedi.facet.sse_turn_failed"
	| "tedi.workstation.repo_clone_failed"
	| "tedi.workstation.git_cli_failed"
	| "tedi.workstation.repo_load_failed"
	| "tedi.codemode.event_projection_failed"
	| "tedi.computer.wake_dispatch_failed"
	| "tedi.codemode.approval_repair_schedule_failed"
	| "tedi.browser.egress_denial_audit_failed";

type RuntimeStateEvent =
	| "tedi.computer.wake_context_unavailable"
	| "tedi.codemode.approval_repair_exhausted";

type RuntimeDiagnosticEvent =
	| "tedi.runtime.turn_mirror_unavailable"
	| "tedi.runtime.failed_turn_mirror_unavailable";

function retryableFlag(error: unknown): boolean | undefined {
	if (!error || typeof error !== "object") return undefined;
	try {
		const value = (error as { retryable?: unknown }).retryable;
		return typeof value === "boolean" ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Code-owned and infrastructure phrases that are safe to name. Matching only
 * reports which fixed phrases occur; the message text itself is never logged.
 */
const SAFE_FAILURE_PHRASES = [
	"context_length_exceeded",
	"no such column",
	"no such table",
	"SQLITE_ERROR",
	"SQLITE_BUSY",
	"D1_ERROR",
	"Cannot use a pool after calling end on the pool",
	"Network connection lost",
	"will never generate a response",
	"exceeded timeout",
	"timed out",
	"overloaded",
	"storage caused object to be reset",
	"reset because its code was updated",
	"exceeded its memory limit",
	"Inference blocked by billing policy",
	"Inference admission service temporarily unavailable",
	"Billing admission returned an invalid response",
	"Billing admission changed the settlement mode",
	"Execution admission expired before send",
	"Paid inference requires",
	"Provider dispatch has no prepared attempt",
	"changed before dispatch",
	"canceled before dispatch",
	"Private inference",
	"not configured in the trusted model catalog",
	"Compaction summary empty",
	"Compaction source branch changed",
	"Compaction already dispatched; reconciliation required",
	"Compaction model result unknown; reconciliation required",
	"Compaction dispatched without verified commit; reconciliation required",
	"Compaction dispatched journal changed",
	"Missing original compaction operation",
	"Compaction terminal receipt missing",
	"Azure OpenAI observer",
	"constraint failed",
	"Chat inference denied for canceled or stopped run",
	"Chat inference requires a run identity",
	"Runtime admission denies new work",
	"Parent service generation changed",
	"Conflicting inference receipt",
	"Durable provider-call ceiling reached",
	"Inference ended without a durable usage receipt",
	"Interrupted tool effects require reconciliation",
	"Invalid durable",
	"Invalid inference token estimate",
	"Invalid provider",
	"Original accounting requires explicit state cutover",
	"Pi accounting invocation was not initialized",
	"Pi accounting requires a run identity",
	"Provider dispatch has no started reserved attempt",
	"Step receipt has no",
	"durable inference attempt",
] as const;

/** Error class names this runtime or the platform assigns; never caller text. */
const SAFE_FAILURE_NAMES: ReadonlySet<string> = new Set([
	"PiAccountingError",
	"CompactionReconciliationError",
	"BillingAdmissionError",
	"AiRequestTooLargeError",
	"TimeoutError",
	"AbortError",
	"MissingTediSecretError",
	"StateBatchOperationError",
	"BrowserBudgetExceededError",
	"WorkspacePathError",
	"ChatTurnReceiptError",
	"SessionObjectiveDeniedError",
	"DelegationStateDeniedError",
]);

/** The thrown error's own class when code-owned, else its safe topology type. */
function failureName(error: unknown): string {
	try {
		if (error instanceof Error && SAFE_FAILURE_NAMES.has(error.name))
			return error.name;
	} catch {
		// Fall back to the structural type below.
	}
	return exceptionTopology(error).type;
}

export function runtimeFailureClasses(error: unknown): {
	messageClass?: string[];
	exceptionNames?: string[];
} {
	const texts: string[] = [];
	const names: string[] = [];
	let current: unknown = error;
	for (let depth = 0; depth < 4; depth++) {
		try {
			if (!(current instanceof Error)) break;
			texts.push(String(current.message));
			if (SAFE_FAILURE_NAMES.has(current.name)) names.push(current.name);
			current = current.cause;
		} catch {
			break;
		}
	}
	const haystack = texts.join("\n").toLowerCase();
	const matched = SAFE_FAILURE_PHRASES.filter((phrase) =>
		haystack.includes(phrase.toLowerCase()),
	);
	return {
		...(matched.length ? { messageClass: matched } : {}),
		...(names.length ? { exceptionNames: names } : {}),
	};
}

/** Log code-owned events and bounded diagnostics supplied by each caller. */
export function logTediRuntimeFailure(
	event: RuntimeFailureEvent,
	error: unknown,
	level: "warn" | "error" = "warn",
	details?:
		| {
				reportType: ReportInfo["kind"];
				taskId?: number;
				conversationId?: number;
				reason?: Extract<ReportInfo, { reason: unknown }>["reason"];
				callback?: Extract<ReportInfo, { kind: "host_error" }>["callback"];
				errorMessage?: string;
				sqlState?: string;
		  }
		| { parserCode: (typeof POSTAL_ERROR_CODES)[number] | "unknown" }
		| { errorName: string; stage: ConversationTurnStage }
		| { task: ParentMaintenanceTask; operationId: string }
		| { submissionStatus: string }
		| {
				stage: "approval_lookup" | "replay_authorization";
				executionId: string;
				approvalRequestId: string;
		  },
): void {
	const retryable =
		event === "tedi.runtime.websocket_error" ? retryableFlag(error) : undefined;
	const classes = runtimeFailureClasses(error);
	return console[level]({
		component: "tedi-runtime",
		event,
		...details,
		...(retryable !== undefined ? { retryable } : {}),
		exception: exceptionTopology(error),
		...classes,
		...(event === "tedi.runtime.agent_error"
			? {
					errorName: failureName(error),
					messageClass: classes.messageClass ?? ["unclassified"],
				}
			: {}),
	});
}

/**
 * The thrown value's class as declared in code (the bundle keeps names). A
 * caller can set `error.name`, but not the constructor of a value thrown here.
 */
function thrownClassName(error: unknown): string {
	try {
		if (error && typeof error === "object") {
			const name = Object.getPrototypeOf(error)?.constructor?.name;
			if (typeof name === "string" && /^[A-Za-z_$][\w$]{0,63}$/.test(name))
				return name;
		}
	} catch {
		// Fall back to the structural type below.
	}
	return exceptionTopology(error).type;
}

/** An HTTP status carried by the error or its first causes, if any. */
function upstreamStatus(error: unknown): number | undefined {
	let current: unknown = error;
	for (
		let depth = 0;
		depth < 4 && current && typeof current === "object";
		depth++
	) {
		try {
			const record = current as { status?: unknown; statusCode?: unknown };
			const status = record.status ?? record.statusCode;
			if (
				Number.isInteger(status) &&
				(status as number) >= 100 &&
				(status as number) <= 599
			)
				return status as number;
			current = (current as { cause?: unknown }).cause;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** A proxied facet tool threw: name the tool, its error class and any status. */
export function logTediProxiedToolFailure(tool: string, error: unknown): void {
	const status = upstreamStatus(error);
	console.error({
		component: "tedi-runtime",
		event: "tedi.facet.proxied_tool_failed",
		tool: tool.slice(0, 128),
		errorName: thrownClassName(error),
		...(status !== undefined ? { status } : {}),
		exception: exceptionTopology(error),
		...runtimeFailureClasses(error),
	});
}

/** Where a facet conversation turn was when it failed. */
export type ConversationTurnStage =
	| "configure"
	| "open_facet"
	| "run_turn"
	| "finish_receipt";

export function logTediConversationTurnFailure(
	error: unknown,
	stage: ConversationTurnStage,
	level: "warn" | "error",
): void {
	logTediRuntimeFailure("tedi.facet.conversation_turn_failed", error, level, {
		errorName: failureName(error),
		stage,
	});
}

/** The final-report submission settled without an answer. */
export function logTediFinalReportFailure(
	submissionStatus: string,
	error: unknown,
): void {
	logTediRuntimeFailure("tedi.pi.final_report_failed", error, "error", {
		submissionStatus,
	});
}

const writePiReport = createTelemetryWriter("tedi.pi.report");

const POSTAL_ERROR_CODES = [
	"EINVALIDOPTION",
	"EINVALIDINPUT",
	"EPARSERREUSED",
	"EMAXNESTINGDEPTH",
	"EMAXHEADERSIZE",
	"EMAXPARTCOUNT",
	"EMAXFORWARDEDADDRESSES",
] as const;
const writeEmailParseFailure = createTelemetryWriter(
	"tedi.runtime.email_parse_failed",
);

export function logTediEmailParseFailure(error: unknown): void {
	writeEmailParseFailure(() => {
		let code: unknown;
		try {
			code =
				error && typeof error === "object"
					? (error as { code?: unknown }).code
					: undefined;
		} catch {
			// Treat inaccessible error metadata as unknown.
		}
		const parserCode =
			POSTAL_ERROR_CODES.find((allowed) => allowed === code) ?? "unknown";
		return logTediRuntimeFailure(
			"tedi.runtime.email_parse_failed",
			error,
			"warn",
			{ parserCode },
		);
	});
}

/** Keep only the database error code, including when Drizzle wraps the error. */
function postgresSqlState(error: unknown): string | undefined {
	for (
		let depth = 0;
		depth < 8 && error !== null && typeof error === "object";
		depth++
	) {
		try {
			const { code, cause } = error as { code?: unknown; cause?: unknown };
			if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
			error = cause;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Host failures retain a bounded message; other reports omit thrown payloads. */
export function logTediPiReport(report: Report): void {
	const { error, ...info } = report;
	const task = "task" in info ? info.task : undefined;
	writePiReport(() => {
		const sqlState = postgresSqlState(error);
		return logTediRuntimeFailure("tedi.pi.report", error, "error", {
			reportType: info.kind,
			...(sqlState !== undefined ? { sqlState } : {}),
			...(task
				? { taskId: task.id, conversationId: task.conversationId }
				: "conversationId" in info
					? { conversationId: info.conversationId }
					: {}),
			...("reason" in info ? { reason: info.reason } : {}),
			...(info.kind === "host_error"
				? {
						callback: info.callback,
						errorMessage: serializeException(error).message,
					}
				: {}),
		});
	});
}

/** A missing platform client has no exception to project. */
export function logTediRuntimeDiagnostic(
	event: RuntimeDiagnosticEvent,
	level: "warn" | "error" = "warn",
): void {
	console[level](
		JSON.stringify({
			_tr: "mirror_skipped",
			component: "tedi-runtime",
			event,
			reason: "no_platform_client",
		}),
	);
}

/** Analytics dimensions must not take an untrusted Error name. */
export function runtimeFailureType(error: unknown): string {
	return exceptionTopology(error).type;
}

/** What started the turn and a hashed tedi reference (`tediLogRef`). */
export interface FacetBudgetStopOrigin {
	trigger: TurnTriggerKind;
	tediRef: string;
}

export function logTediFacetBudgetStop(
	surface: "conversation" | "sse",
	reason: FacetBudgetStopReason | "billing_policy_denied",
	budgetName: FacetBudgetName | RuntimeEntitlementDenialCode,
	origin: FacetBudgetStopOrigin,
): void {
	// Used-up credits are an expected policy outcome, not a runtime fault.
	console[reason === "billing_policy_denied" ? "warn" : "error"]({
		component: "tedi-runtime",
		event: "tedi.facet.budget_stopped",
		surface,
		reason,
		budgetName,
		trigger: origin.trigger,
		tediRef: origin.tediRef,
	});
}

/** Billing denials that stop a turn on a credit or spend budget. */
export function isBillingBudgetStop(
	code: RuntimeEntitlementDenialCode,
): boolean {
	switch (code) {
		case "monthly_credit_limit_reached":
		case "tedi_monthly_credit_cap_reached":
		case "member_monthly_credit_cap_reached":
		case "work_budget_exhausted":
		case "provider_spend_limit_reached":
			return true;
		default:
			return false;
	}
}

export function logTediFacetBillingBudgetStop(
	surface: "conversation" | "sse",
	code: RuntimeEntitlementDenialCode,
	origin: FacetBudgetStopOrigin,
): void {
	if (isBillingBudgetStop(code))
		logTediFacetBudgetStop(surface, "billing_policy_denied", code, origin);
}

/**
 * A turn no person started was refused on a budget after this tedi already
 * logged its hourly `tedi.facet.budget_stopped` line.
 */
export function logTediFacetBudgetPaused(
	origin: FacetBudgetStopOrigin,
	budgetName: RuntimeEntitlementDenialCode,
	resumesAt: string | null,
): void {
	console.warn({
		component: "tedi-runtime",
		event: "tedi.facet.budget_paused",
		budgetName,
		trigger: origin.trigger,
		tediRef: origin.tediRef,
		resumesAt,
	});
}

/** Report a fixed failure state with no exception or request identifiers. */
export function logTediRuntimeState(
	event: RuntimeStateEvent,
	level: "warn" | "error" = "warn",
): void {
	console[level]({ component: "tedi-runtime", event });
}

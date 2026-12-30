import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import type { ReportInfo } from "@earendil-works/pi-durable";
import type { ParentMaintenanceTask } from "./pi-parent-maintenance";
import {
	runtimeFailureClasses,
	runtimeFailureName,
} from "./runtime-failure-classification";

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
	| "tedi.runtime.cron_expiry_migration_failed"
	| "tedi.runtime.workflow_terminal_mirror_failed"
	| "tedi.runtime.mcp_failed_turn_mirror_failed"
	| "tedi.runtime.mcp_ledger_mirror_queue_failed"
	| "tedi.runtime.voice_ledger_mirror_queue_failed"
	| "tedi.runtime.workflow_ledger_mirror_failed"
	| "tedi.runtime.workflow_learning_failed"
	| "tedi.runtime.workflow_dispatch_record_failed"
	| "tedi.runtime.workflow_watchdog_schedule_failed"
	| "tedi.runtime.turn_start_failed"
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

/** Where a facet conversation turn was when it failed. */
export type ConversationTurnStage =
	| "configure"
	| "open_facet"
	| "run_turn"
	| "finish_receipt";

function retryableFlag(error: unknown): boolean | undefined {
	if (!error || typeof error !== "object") return undefined;
	try {
		const value = (error as { retryable?: unknown }).retryable;
		return typeof value === "boolean" ? value : undefined;
	} catch {
		return undefined;
	}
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
		| {
				errorName: string;
				stage: ConversationTurnStage;
				reason: string;
				wallMs: number;
				billingCode?: string;
				status?: number;
		  }
		| { task: ParentMaintenanceTask; operationId: string }
		| { submissionStatus: string; sqlState?: string }
		| {
				stage: "approval_lookup" | "replay_authorization";
				executionId: string;
				approvalRequestId: string;
		  },
): void {
	const retryable =
		event === "tedi.runtime.websocket_error" ? retryableFlag(error) : undefined;
	const finalReport = event === "tedi.pi.final_report_failed";
	const classes = runtimeFailureClasses(error, { includeText: finalReport });
	return console[level]({
		component: "tedi-runtime",
		event,
		...details,
		...(retryable !== undefined ? { retryable } : {}),
		exception: exceptionTopology(error),
		...classes,
		...(finalReport && classes.messageClass
			? { errorMessage: classes.messageClass.join("; ") }
			: {}),
		...(event === "tedi.runtime.agent_error"
			? {
					errorName: runtimeFailureName(error),
					messageClass: classes.messageClass ?? ["unclassified"],
				}
			: {}),
	});
}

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

/** Report a fixed failure state with no exception or request identifiers. */
export function logTediRuntimeState(
	event: RuntimeStateEvent,
	level: "warn" | "error" = "warn",
): void {
	console[level]({ component: "tedi-runtime", event });
}

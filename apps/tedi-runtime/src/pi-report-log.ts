import type { Report } from "@earendil-works/pi-durable";
import { serializeException } from "@tedix/worker-kit/logger";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import { logTediRuntimeFailure } from "./runtime-failure-log";

const writePiReport = createTelemetryWriter("tedi.pi.report");
const writeFinalReportFailure = createTelemetryWriter(
	"tedi.pi.final_report_failed",
);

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

/** The final-report submission settled without an answer. */
export function logTediFinalReportFailure(
	submissionStatus: string,
	error: unknown,
): void {
	writeFinalReportFailure(() => {
		const sqlState = postgresSqlState(error);
		return logTediRuntimeFailure(
			"tedi.pi.final_report_failed",
			error,
			"error",
			{
				submissionStatus,
				...(sqlState !== undefined ? { sqlState } : {}),
			},
		);
	});
}

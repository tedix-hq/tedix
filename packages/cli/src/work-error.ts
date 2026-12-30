import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { BoardError } from "./work-identity";

/** Admission codes are more specific than the transport's CONFLICT code. */
export function workErrorReason(error: unknown): string | undefined {
	if (!isRecord(error)) return undefined;
	const data = isRecord(error.data) ? error.data : undefined;
	for (const value of [data?.rejectionCode, error.reason, error.code]) {
		if (typeof value === "string" && value.trim()) return value;
	}
	return undefined;
}

/** Some gateways put the code only in the text: "MCP tool error: NOT_FOUND: …". */
export function isWorkNotFound(error: BoardError): boolean {
	return (
		error.code === "NOT_FOUND" ||
		/^(?:MCP tool error: )?NOT_FOUND:/.test(error.message)
	);
}

export function workErrorDetails(error: BoardError, id?: string) {
	const reason =
		workErrorReason(error) ??
		(isWorkNotFound(error) ? "NOT_FOUND" : "WORK_ERROR");
	let nextCommands: string[];
	let hint = error.hint;
	if (hint) {
		nextCommands = [];
	} else if (
		/verified external-agent session/i.test(error.message) ||
		/identity|session_required/i.test(reason)
	) {
		nextCommands = ["tedix agent status --json", "tedix agent start --help"];
	} else if (error.message.includes("Epics are listed with:")) {
		nextCommands = ["tedix work epics"];
	} else if (isWorkNotFound(error)) {
		// Reading the same id again fails the same way.
		nextCommands = ["tedix work list", "tedix work find --help"];
	} else if (!id || error.message.startsWith("Unknown work verb")) {
		nextCommands = ["tedix work --help"];
	} else if (
		/stale_attempt|invalid_lease|lease_lost|attempt_expired|attempt_not_cached/i.test(
			reason,
		)
	) {
		nextCommands = [`tedix work context ${id}`, `tedix work start ${id}`];
	} else if (
		error.code === "CONFLICT" &&
		id &&
		typeof error.data?.currentWorkItemVersion === "number"
	) {
		const currentVersion = error.data?.currentWorkItemVersion;
		nextCommands = [`tedix work get ${id}`];
		hint = `Re-read once, then retry once with --expected-work-item-version ${currentVersion} and updated changes; do not resend the same request.`;
	} else {
		nextCommands = [`tedix work readiness ${id}`, `tedix work context ${id}`];
	}
	return {
		reason,
		message: error.message,
		nextCommands,
		...(hint ? { hint } : {}),
	};
}

/** The one `--json` failure shape for every `tedix work` error, local or server. */
export function workErrorPayload(error: BoardError, id?: string) {
	const details = workErrorDetails(error, id);
	return { error: { ...error, ...details }, ...details };
}

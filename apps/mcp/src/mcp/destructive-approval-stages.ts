import { isRecord } from "@tedix/api-contract/utils/is-record";
import { APPROVAL_REASON_MAX_LENGTH } from "@tedix/agent-governance/types";

export function approvalReason(content: unknown): string | null {
	if (!content || typeof content !== "object" || Array.isArray(content)) {
		return null;
	}
	const record = content as Record<string, unknown>;
	if (isRecord(record.content)) return approvalReason(record.content);
	if (isRecord(record.approval)) return approvalReason(record.approval);
	const reason = record.reason;
	return typeof reason === "string" && reason.trim().length > 0
		? reason.trim()
		: null;
}

export function evidenceReason(reason: string): string {
	return reason.slice(0, APPROVAL_REASON_MAX_LENGTH);
}

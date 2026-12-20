import { isRecord } from "@tedix/api-contract/utils/is-record";

import { type TerminalOutput, routeKind, unrenderedAnswerText } from "./format";
import { statusColor, cyan } from "./format-colors";
import { type HomeRunSummary, summarizeHomePayload } from "./home-payload";
import { stringValue } from "./home-payload-string";
import { isPendingHomeApproval } from "./home-run-approval";
import { renderMarkdown } from "./markdown";
import { type ColorMode, stripControlChars } from "./terminal";

export function formatSummary(
	summary: HomeRunSummary,
	json: boolean,
	mode: ColorMode = { enabled: false },
): string[] {
	const lines: string[] = [];
	if (json) {
		lines.push(JSON.stringify(summary, null, 2));
		return lines;
	}
	const route = routeKind(summary);
	const statusToken = summary.status
		? `status=${statusColor(summary.status, mode)}`
		: null;
	const header = [
		`run=${summary.homeRunId}`,
		statusToken,
		route ? `route=${route}` : null,
		summary.targetTediLabel || summary.targetTediId
			? `target=${summary.targetTediLabel ?? summary.targetTediId}`
			: null,
		summary.delegatedTediId ? `delegated=${summary.delegatedTediId}` : null,
		summary.childRunId ? `child=${summary.childRunId}` : null,
		summary.workItemId ? `workItem=${summary.workItemId}` : null,
		summary.delegationStatus ? `delegation=${summary.delegationStatus}` : null,
	]
		.filter(Boolean)
		.join(" ");
	// The raw run=/status=/route= envelope is debug noise in normal chat — the
	// answer + any delegation/approval lines below carry what a user needs. Show
	// the technical header only under TEDIX_DEBUG.
	if (process.env.TEDIX_DEBUG === "1" || process.env.TEDIX_DEBUG === "true") {
		lines.push(`\n${header}`);
	}
	if (summary.progressDetail && summary.status !== "completed") {
		lines.push(summary.progressDetail);
	}
	if (summary.delegationError) {
		lines.push(`Delegation error: ${summary.delegationError}`);
	}
	if (
		(process.env.TEDIX_DEBUG === "1" || process.env.TEDIX_DEBUG === "true") &&
		summary.delegationMode &&
		!summary.childRunId
	) {
		lines.push(
			`Delegation decision: ${summary.delegationMode}${
				summary.delegationReason ? ` (${summary.delegationReason})` : ""
			}`,
		);
	}
	if (
		(process.env.TEDIX_DEBUG === "1" || process.env.TEDIX_DEBUG === "true") &&
		summary.delegationStatus &&
		!summary.childRunId
	) {
		lines.push(`Delegation status: ${summary.delegationStatus}`);
		if (summary.delegationResolution) {
			lines.push(
				`Delegation resolution: ${snippet(summary.delegationResolution, 220)}`,
			);
		}
	}
	if (
		(process.env.TEDIX_DEBUG === "1" || process.env.TEDIX_DEBUG === "true") &&
		summary.approvedDelegationWorkOrder
	) {
		const workOrder = summary.approvedDelegationWorkOrder;
		lines.push("Approved delegation work order:");
		if (workOrder.objective) {
			lines.push(`  objective: ${snippet(workOrder.objective, 220)}`);
		}
		if (workOrder.outputContract) {
			lines.push(`  output: ${snippet(workOrder.outputContract, 220)}`);
		}
	}
	const text = unrenderedAnswerText(summary);
	if (text) lines.push(`\n${renderMarkdown(text, mode)}`);
	if (isPendingHomeApproval(summary)) {
		lines.push(
			`\nApproval required. ${cyan(`/approve ${summary.homeRunId}`, mode)} or ${cyan(`/reject ${summary.homeRunId}`, mode)} (optionally add a note) — or from a shell, ${cyan(`tedix approve ${summary.homeRunId}`, mode)}.`,
		);
	}
	if (summary.status === "failed" && summary.workItemId) {
		lines.push(
			`\nRecovery available: ${cyan(`/retry ${summary.workItemId}`, mode)}. Use ${cyan(`/inspect ${summary.homeRunId}`, mode)} for full evidence first.`,
		);
	}
	lines.push("");
	return lines;
}

export function printSummary(
	summary: HomeRunSummary,
	json: boolean,
	mode: ColorMode = { enabled: false },
	sink: TerminalOutput = console,
): void {
	for (const line of formatSummary(summary, json, mode)) sink.log(line);
}

export function printUnknownPayload(
	payload: unknown,
	json: boolean,
	sink: TerminalOutput = console,
) {
	const summary = summarizeHomePayload(payload);
	if (summary) {
		printSummary(summary, json, undefined, sink);
		return;
	}
	sink.log(
		json
			? JSON.stringify(payload ?? null, null, 2)
			: JSON.stringify(payload ?? null),
	);
}

export function arrayValue(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function numberValue(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

export function snippet(value: unknown, maxLength = 140): string {
	if (maxLength <= 3) {
		const raw = stringValue(value) ?? "";
		return raw.slice(0, Math.max(0, maxLength));
	}
	const text =
		stripControlChars(stringValue(value) ?? "")
			.replace(/\s+/g, " ")
			.trim() ?? "";
	if (text.length <= maxLength) return text;
	return `${text.slice(0, maxLength - 3)}...`;
}

export function metadataRouteKind(
	record: Record<string, unknown>,
): string | undefined {
	const metadata = isRecord(record.metadata) ? record.metadata : {};
	const route = isRecord(metadata.kernelRoute) ? metadata.kernelRoute : {};
	return stringValue(route.routeKind);
}

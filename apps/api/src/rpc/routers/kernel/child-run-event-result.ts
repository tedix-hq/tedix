import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import { readCreditStop } from "@tedix/api-contract/schemas/runtime-entitlements";
import { nonNullRecord } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

/**
 * Accept a JSON object or array, either directly or as a whole string with
 * optional backticks. This mirrors the Tedix OS typed-card parser.
 */
export function structuredResultValue(candidate: unknown): unknown {
	if (candidate !== null && typeof candidate === "object") return candidate;
	if (typeof candidate !== "string") return null;
	let rest = candidate.trim();
	if (!rest) return null;
	if (rest.startsWith("```")) {
		const fence =
			/^```[ \t]*(?:json|jsonc|json5)?[ \t]*\n([\s\S]*?)\n?```$/i.exec(rest);
		if (!fence) return null;
		rest = (fence[1] ?? "").trim();
	} else {
		const inline = /^(`{1,2})([\s\S]*?)\1$/.exec(rest);
		if (inline) rest = (inline[2] ?? "").trim();
	}
	const first = rest[0];
	if (first !== "{" && first !== "[") return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(rest) as unknown;
	} catch {
		return null;
	}
	if (parsed === null || typeof parsed !== "object") return null;
	return parsed;
}

function rawResultEnvelope(candidate: unknown): string | null {
	const structured = structuredResultValue(candidate);
	if (structured === null) return null;
	let json: string;
	try {
		json = JSON.stringify(structured);
	} catch {
		return null;
	}
	if (!json || (json[0] !== "{" && json[0] !== "[")) return null;
	// A fence can carry JSON with embedded backticks. Check that it round-trips
	// before emitting the envelope that Tedix OS uses to render a typed card.
	const envelope = `Raw result: \`\`\`json\n${json}\n\`\`\``;
	if (structuredResultValue(envelope.slice("Raw result: ".length)) === null) {
		return null;
	}
	return envelope;
}

export function isToolErrorString(value: unknown): boolean {
	if (typeof value !== "string") return false;
	return /^Execution error:|^timed out|timed out after/i.test(value.trim());
}

function humanizeToolError(raw: string): string {
	const stripped = raw
		.trim()
		.replace(/^Execution error:\s*/i, "")
		.trim();
	const cleaned = stripHttpDetails(stripped);
	const excerpt = cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned;
	return `Tool step errored: ${excerpt}`;
}

function stripHttpDetails(message: string): string {
	return message
		.replace(/\n?(POST|GET|PUT|PATCH|DELETE)\s+https?:\/\/\S+/gi, "")
		.replace(/\n?\d{3}\s+\S[^\n]*/g, "")
		.trim();
}

export function humanizeRunFailedPayload(
	payload: Record<string, unknown>,
): string | null {
	const reason =
		optionalString(payload.reason) ?? optionalString(payload.terminalReason);
	if (reason === "runtime_dropped") {
		return "The tedi runtime dropped this run before it finished — retry.";
	}
	const recoveryReason = optionalString(
		nonNullRecord(payload.recovery)?.reason,
	);
	const recoveryMessage = humanizeRecoveryFailureReason(
		recoveryReason ?? (reason === "recovery_exhausted" ? undefined : reason),
	);
	if (recoveryMessage) return recoveryMessage;
	const error = optionalString(payload.error);
	const creditStop =
		readCreditStop(error) ?? readCreditStop(optionalString(payload.message));
	// Previews travel to chat and Work. Figures stay in the terminal evidence.
	if (creditStop)
		return `Inference blocked by billing policy: ${creditStop.code}`;
	const message =
		optionalString(payload.message) ??
		error ??
		(reason !== undefined ? reason : null);
	if (!message) return null;
	const cleaned = stripHttpDetails(message);
	if (!cleaned) return null;
	return cleaned.length > 200 ? `${cleaned.slice(0, 200)}…` : cleaned;
}

function humanizeRecoveryFailureReason(
	reason: string | undefined,
): string | null {
	switch (reason) {
		case "out_of_memory":
			return "The tedi exceeded the Durable Object memory limit while recovering this turn.";
		case "work_budget_exceeded":
			return "The recovery loop kept making progress but did not converge.";
		case "no_progress_timeout":
			return "The recovery loop stopped making progress.";
		default:
			return null;
	}
}

/** A successful structured tool result counts even without a final message. */
export function hasStructuredToolResult(rows: TediRuntimeEventRow[]): boolean {
	return rows.some((row) => {
		if (row.kind !== "tool.completed") return false;
		const payload = nonNullRecord(row.payload);
		const candidate = payload?.data ?? payload?.result;
		if (isToolErrorString(candidate)) return false;
		return structuredResultValue(candidate) !== null;
	});
}

type KernelWorkflowInspection = {
	status: string;
	workflowRunId: string;
	workflowSlug: string;
	workflowTediId: string | null;
};

/** Project the tool result identity that Tedix OS uses to fetch the live workflow. */
export function workflowInspectionFromEvents(
	rows: TediRuntimeEventRow[],
): KernelWorkflowInspection | null {
	for (const row of rows) {
		if (row.kind !== "tool.completed") continue;
		const payload = nonNullRecord(row.payload);
		const result = [payload?.data, payload?.result, payload?.resultIdentity]
			.map((candidate) => nonNullRecord(structuredResultValue(candidate)))
			.find((candidate) => candidate !== undefined);
		const statusResult = nonNullRecord(result?.status);
		const inspection = nonNullRecord(result?.inspection);
		const inspectionRun = nonNullRecord(inspection?.run);
		const revision = nonNullRecord(inspection?.revision);
		const statusRunId = optionalString(statusResult?.id);
		const inspectionRunId = optionalString(inspectionRun?.id);
		const workflowRunId = statusRunId ?? inspectionRunId;
		const workflowSlug = optionalString(revision?.skillSlug);
		if (
			!workflowRunId ||
			!workflowSlug ||
			(statusRunId && inspectionRunId && statusRunId !== inspectionRunId)
		) {
			continue;
		}
		return {
			status:
				optionalString(statusResult?.status) ??
				optionalString(inspectionRun?.status) ??
				"unknown",
			workflowRunId,
			workflowSlug,
			workflowTediId:
				optionalString(statusResult?.tediId) ??
				optionalString(inspectionRun?.tediId) ??
				null,
		};
	}
	return null;
}

/**
 * Prefer the child's message. With no message, use the newest structured tool
 * result, or the newest tool error if no structured result can be displayed.
 */
export function childRunPreviewFromEvents(
	rows: TediRuntimeEventRow[],
	rawPreview: string | null,
): string | null {
	const prosePreview =
		rawPreview !== null && rawPreview.trim().length > 0 ? rawPreview : null;
	if (prosePreview !== null) {
		return rawResultEnvelope(prosePreview) ?? prosePreview;
	}
	let firstToolError: string | null = null;
	for (const row of rows) {
		if (row.kind !== "tool.completed") continue;
		const payload = nonNullRecord(row.payload);
		const candidate = payload?.data ?? payload?.result;
		if (isToolErrorString(candidate)) {
			if (firstToolError === null && typeof candidate === "string") {
				firstToolError = candidate;
			}
			continue;
		}
		const envelope = rawResultEnvelope(candidate);
		if (envelope) return envelope;
	}
	if (firstToolError !== null) {
		return humanizeToolError(firstToolError);
	}
	return rawPreview;
}

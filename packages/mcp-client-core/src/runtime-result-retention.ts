import type { RetainedToolResultRef } from "./runtime.js";

export const DEFAULT_MAX_TOOL_RESULT_CHARS = 12_000;

export function truncate(
	text: string,
	maxChars = DEFAULT_MAX_TOOL_RESULT_CHARS,
): string {
	if (text.length <= maxChars) return text;
	const marker = "\n...(truncated)";
	if (maxChars <= marker.length) return text.slice(0, Math.max(0, maxChars));
	const preview = text.slice(0, maxChars - marker.length).trimEnd();
	return `${preview}${marker}`;
}

/**
 * Bound a ledger payload while keeping STRUCTURED results parseable so the
 * kernel/Tedix OS can render typed cards. Plain PROSE strings are char-clipped at
 * `maxChars` and end with the `...(truncated)` marker when there is room.
 * Structured payloads —
 * non-null objects/arrays, AND strings that are themselves a complete JSON
 * object/array (the shape `tedix_mcp_code` returns its result in: a stringified
 * object) — become a small, parseable envelope that preserves completion
 * evidence. Char-clipping structured payloads into unparseable fragments is
 * exactly what left delegated-tedi tool results un-cardable on the Tedix OS.
 */
export function truncatePayload(value: unknown, maxChars: number): unknown {
	let text: string | undefined;
	try {
		text = typeof value === "string" ? value : JSON.stringify(value);
	} catch {
		text = String(value);
	}
	if (text === undefined || text.length <= maxChars) return value;
	const structuredLike =
		(value !== null && typeof value === "object") ||
		(typeof value === "string" && isCompleteJsonStructure(text));
	if (!structuredLike) return truncate(text, maxChars);
	const structuredValue =
		typeof value === "string" ? (JSON.parse(text) as unknown) : value;
	const completionEvidence = findCompletionEvidence(structuredValue);
	const envelope = (previewChars: number) => ({
		__tedix_truncated: true,
		originalChars: text.length,
		originalType: Array.isArray(structuredValue) ? "array" : "object",
		preview: text.slice(0, previewChars),
		...(completionEvidence ? { completionEvidence } : {}),
		instruction:
			"Result exceeded the model-facing limit. Re-run with server-side filtering or return a smaller projection.",
	});
	let low = 0;
	let high = Math.min(text.length, maxChars);
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (JSON.stringify(envelope(middle)).length <= maxChars) {
			low = middle;
		} else {
			high = middle - 1;
		}
	}
	return envelope(low);
}

export function serializedResultChars(value: unknown): number {
	try {
		return (typeof value === "string" ? value : JSON.stringify(value)).length;
	} catch {
		return String(value).length;
	}
}

export function retentionFailureMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return truncate(message, 500);
}

export function withRetentionMetadata(
	projection: unknown,
	metadata: Record<string, unknown>,
	maxChars: number,
): unknown {
	const merged =
		projection && typeof projection === "object" && !Array.isArray(projection)
			? { ...(projection as Record<string, unknown>), ...metadata }
			: { __tedix_truncated: true, preview: String(projection), ...metadata };
	if (JSON.stringify(merged).length <= maxChars) return merged;
	const preview = typeof merged.preview === "string" ? merged.preview : "";
	const bounded = { ...merged, preview: "" };
	if (JSON.stringify(bounded).length > maxChars) {
		const compact = {
			__tedix_truncated: true,
			providerCallReturned: true,
			doNotRetryProvider: true,
			retained: metadata.retained,
			...(metadata.resultId ? { resultId: metadata.resultId } : {}),
			...(metadata.totalChars ? { totalChars: metadata.totalChars } : {}),
			completionEvidenceOmitted: true,
		};
		return compact;
	}
	let low = 0;
	let high = preview.length;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (
			JSON.stringify({ ...bounded, preview: preview.slice(0, middle) })
				.length <= maxChars
		)
			low = middle;
		else high = middle - 1;
	}
	return { ...bounded, preview: preview.slice(0, low) };
}

export interface ProjectedToolResult {
	modelResult: unknown;
	retainedResult?: RetainedToolResultRef;
	retentionError?: string;
}

function findCompletionEvidence(
	value: unknown,
	depth = 0,
): Record<string, unknown> | null {
	if (depth > 8 || value === null || value === undefined) return null;
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findCompletionEvidence(item, depth + 1);
			if (found) return found;
		}
		return null;
	}
	if (typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	const evidence = record.completionEvidence;
	if (evidence && typeof evidence === "object" && !Array.isArray(evidence)) {
		return evidence as Record<string, unknown>;
	}
	for (const item of Object.values(record)) {
		const found = findCompletionEvidence(item, depth + 1);
		if (found) return found;
	}
	return null;
}

/**
 * True when `text` is a COMPLETE JSON object or array (not prose, not a partial
 * fragment). Only attempted for over-`maxChars` strings, so the parse cost is
 * bounded to the rare large-result path.
 */
function isCompleteJsonStructure(text: string): boolean {
	const first = text.trimStart()[0];
	if (first !== "{" && first !== "[") return false;
	try {
		const parsed = JSON.parse(text);
		return parsed !== null && typeof parsed === "object";
	} catch {
		return false;
	}
}

/**
 * The EXECUTOR's own execution receipt for a Code Mode program, carried beside
 * `result` in the gateway envelope. The generic result normalizer unwraps the
 * MCP transport shape before the Code Mode-only envelope stripper removes
 * `result`, so capture the receipt first.
 * would drop it — which is exactly how a delegation that demonstrably called
 * tools reached the proof gate as UNKNOWN evidence: the per-call
 * `completionEvidence` lives inside the inner tool results, and a program that
 * returns a hand-built projection never carries it out.
 */
export function codeResultCompletionEvidence(
	value: unknown,
): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const evidence = (value as Record<string, unknown>).completionEvidence;
	return evidence && typeof evidence === "object" && !Array.isArray(evidence)
		? (evidence as Record<string, unknown>)
		: null;
}

export function codeResultIdentity(
	value: unknown,
): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const identity = (value as Record<string, unknown>).resultIdentity;
	return identity && typeof identity === "object" && !Array.isArray(identity)
		? (identity as Record<string, unknown>)
		: null;
}

export function codeResultProjection(
	value: unknown,
): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const projection = (value as Record<string, unknown>).resultProjection;
	return projection &&
		typeof projection === "object" &&
		!Array.isArray(projection)
		? (projection as Record<string, unknown>)
		: null;
}

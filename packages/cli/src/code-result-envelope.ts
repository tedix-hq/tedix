import { isRecord } from "@tedix/api-contract/utils/is-record";
import { stripControlChars } from "./terminal";

export interface CodeCallFailure {
	tool: string;
	error?: string;
}

export function innerFailures(raw: unknown): CodeCallFailure[] {
	if (!isRecord(raw) || raw.partial !== true || !Array.isArray(raw.failures))
		return [];
	return raw.failures.flatMap((failure) =>
		isRecord(failure) && typeof failure.tool === "string"
			? [
					{
						tool: failure.tool,
						...(typeof failure.error === "string"
							? { error: failure.error }
							: {}),
					},
				]
			: [],
	);
}

/** Stderr lines naming each failed inner call, so a partial run is never read as success. */
export function innerFailureMessage(failures: CodeCallFailure[]): string {
	const lines = failures.map(
		(failure) =>
			`  ${stripControlChars(failure.tool)}${failure.error ? `: ${stripControlChars(failure.error)}` : ""}`,
	);
	return [
		`[tedix] ${failures.length} inner tool call(s) failed, whatever the result above shows:`,
		...lines,
	].join("\n");
}

/** Handle envelope emitted when the gateway kept an over-budget result whole. */
export interface CodeResultHandle {
	handle: string;
	/** Characters of the full compact JSON. */
	total?: number;
	keys?: string[];
	length?: number;
	expiresAt?: string;
	preview: string;
}

export function handleEnvelope(value: unknown): CodeResultHandle | null {
	if (!isRecord(value)) return null;
	if (value.__tedix_result_handle !== true) return null;
	if (typeof value.handle !== "string" || typeof value.preview !== "string")
		return null;
	return {
		handle: value.handle,
		...(typeof value.total === "number" ? { total: value.total } : {}),
		...(Array.isArray(value.keys)
			? { keys: value.keys.filter((key) => typeof key === "string") }
			: {}),
		...(typeof value.length === "number" ? { length: value.length } : {}),
		...(typeof value.expiresAt === "string"
			? { expiresAt: value.expiresAt }
			: {}),
		preview: value.preview,
	};
}

/** Structured truncation envelope emitted by Tedix Code Mode gateways. */
export function truncationEnvelope(value: unknown): {
	approxTokens?: number;
	hint: string;
	preview: string;
} | null {
	if (!isRecord(value)) return null;
	if (value.__tedix_truncated !== true) return null;
	if (typeof value.preview !== "string") return null;
	const approxTokens =
		typeof value.approxTokens === "number" &&
		Number.isFinite(value.approxTokens)
			? value.approxTokens
			: undefined;
	const hint =
		typeof value.guidance === "string" && value.guidance
			? value.guidance
			: "Result truncated by the Code Mode gateway. Narrow the projection, request fewer fields, or paginate.";
	return {
		...(approxTokens !== undefined ? { approxTokens } : {}),
		hint,
		preview: value.preview,
	};
}

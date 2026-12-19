import { scrubText } from "../src/trace-safety";
import {
	MODELS,
	type ManagedResult,
	type ModelRef,
} from "./ledger-qualification-contract";

export const CLI_TIMEOUT_MS = 35_000;

export interface CliFailureEvidence {
	kind: "authorization" | "approval" | "indeterminate";
	exitCode: number | null;
	signal: string | null;
	killed: boolean | null;
	configuredTimeoutMs: number;
	elapsedMs: number | null;
	timedOut: boolean | null;
	errorCode: string | null;
	approvalId: string | null;
	traceId: string | null;
	stderr: string;
	stdout: string;
	rawResponseFile?: string;
}
export function cliFailureEvidence(
	error: unknown,
	payload?: unknown,
): CliFailureEvidence {
	const record = (value: unknown): Record<string, unknown> =>
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	const source = record(error);
	const text = (value: unknown) =>
		typeof value === "string"
			? scrubText(value.slice(0, 65_536)).slice(0, 2000)
			: "";
	const stderr = text(source.stderr);
	const stdout = text(source.stdout);
	let parsed = payload;
	if (!parsed)
		for (const raw of [source.stderr, source.stdout]) {
			if (typeof raw !== "string" || raw.length > 65_536) continue;
			try {
				parsed = JSON.parse(raw);
				break;
			} catch {
				/* Retain bounded redacted text when CLI output is not JSON. */
			}
		}
	const root = record(parsed);
	const records = [
		record(root.error),
		record(record(root.json).error),
		record(root.json),
		root,
	];
	const scalar = (value: unknown) =>
		typeof value === "string" &&
		/^[A-Za-z0-9_.:-]{1,128}$/.test(value) &&
		scrubText(value) === value
			? value
			: null;
	const field = (name: string) =>
		records.map((row) => scalar(row[name])).find(Boolean) ?? null;
	const parsedCode = field("code");
	const errorCode =
		parsedCode ??
		scalar(source.code) ??
		stderr.match(/^(?:Error:\s*)?(UNAUTHORIZED|FORBIDDEN)\b/m)?.[1] ??
		null;
	const httpStatus =
		records
			.map((row) => row.statusCode ?? row.status)
			.find((value) => value === 401 || value === 403) ??
		stderr.match(/^(?:Error:\s*)?HTTP (401|403)\b/m)?.[1];
	const approvalId = field("approvalId");
	const approval =
		!!approvalId ||
		records.some(
			(row) =>
				row.resultType === "input_required" ||
				["requires_approval", "approval_required", "input_required"].includes(
					String(row.status),
				),
		);
	return {
		kind:
			["UNAUTHORIZED", "FORBIDDEN"].includes(errorCode ?? "") ||
			httpStatus !== undefined
				? "authorization"
				: approval
					? "approval"
					: "indeterminate",
		exitCode: typeof source.code === "number" ? source.code : null,
		signal: scalar(source.signal),
		killed: typeof source.killed === "boolean" ? source.killed : null,
		configuredTimeoutMs: CLI_TIMEOUT_MS,
		elapsedMs:
			typeof source.cliElapsedMs === "number" &&
			Number.isFinite(source.cliElapsedMs)
				? source.cliElapsedMs
				: null,
		timedOut: errorCode === "ETIMEDOUT" ? true : null,
		errorCode,
		approvalId,
		traceId: field("traceId") ?? field("trace_id"),
		stderr,
		stdout,
		...(typeof source.rawResponseFile === "string"
			? { rawResponseFile: source.rawResponseFile }
			: {}),
	};
}
export class ManagedEvaluationDenied extends Error {
	constructor(
		message: string,
		readonly evidence?: CliFailureEvidence,
	) {
		super(message);
	}
}
export class ManagedEvaluationInterrupted extends Error {
	constructor(
		message: string,
		readonly evidence: CliFailureEvidence,
	) {
		super(message);
	}
}
export function cliFailure(error: unknown, payload?: unknown): Error {
	const evidence = cliFailureEvidence(error, payload);
	return evidence.kind === "indeterminate"
		? new ManagedEvaluationInterrupted(
				"Tedix CLI evaluation did not complete; inspect retained failure evidence before continuing",
				evidence,
			)
		: new ManagedEvaluationDenied(
				"Tedix evaluation requires authorization or approval before continuing",
				evidence,
			);
}

function parseManagedEvaluationEnvelope(body: {
	json?: ManagedResult;
	code?: string;
}): ManagedResult {
	if (
		[body.code, body.json?.code].some(
			(code) => code === "UNAUTHORIZED" || code === "FORBIDDEN",
		) ||
		(body.json && /HTTP (401|403)\b/.test(String(body.json.error)))
	)
		throw new ManagedEvaluationDenied(
			"Managed evaluation authorization denied",
			{ ...cliFailureEvidence(null, body), kind: "authorization" },
		);
	if (!body.json || typeof body.json.status !== "string")
		throw new Error(
			"Managed evaluation refused or returned an invalid RPC envelope",
		);
	return body.json;
}

const EVALUATION_RESULT_KEYS = [
	"evaluationId",
	"modelRef",
	"surface",
	"caseId",
	"promptVariant",
	"systemHash",
	"inputHash",
	"status",
	"output",
	"error",
	"providerRequestId",
	"latencyMs",
	"usage",
];
// Mirror the fixed API result contract without introducing a context-core ->
// api-contract dependency. No arbitrary RPC or recursively unwrapped payloads.
function isManagedResult(value: unknown): value is ManagedResult {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	const keys = (input: object, expected: string[]) =>
		JSON.stringify(Object.keys(input).sort()) ===
		JSON.stringify([...expected].sort());
	if (
		!keys(row, EVALUATION_RESULT_KEYS) ||
		![
			"evaluationId",
			"modelRef",
			"surface",
			"caseId",
			"promptVariant",
			"systemHash",
			"inputHash",
		].every((key) => typeof row[key] === "string")
	)
		return false;
	if (
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
			row.evaluationId as string,
		) ||
		!MODELS.includes(row.modelRef as ModelRef) ||
		!["status", "intake", "reply", "lesson"].includes(row.surface as string) ||
		!["production", "shorter_status"].includes(row.promptVariant as string)
	)
		return false;
	if (
		![
			"completed",
			"incomplete",
			"http_error",
			"transport_error",
			"unavailable",
		].includes(row.status as string) ||
		!["output", "error", "providerRequestId"].every(
			(key) => row[key] === null || typeof row[key] === "string",
		) ||
		typeof row.latencyMs !== "number" ||
		!Number.isFinite(row.latencyMs) ||
		row.latencyMs < 0
	)
		return false;
	const usage = row.usage;
	return (
		!!usage &&
		typeof usage === "object" &&
		!Array.isArray(usage) &&
		keys(usage, [
			"inputTokens",
			"outputTokens",
			"totalTokens",
			"cachedInputTokens",
			"reasoningTokens",
		]) &&
		Object.values(usage).every(
			(value) =>
				value === null || (typeof value === "number" && Number.isFinite(value)),
		)
	);
}

export function parseCliEvaluationEnvelope(
	raw: string,
	rawResponseFile?: string,
): ManagedResult {
	let envelope: unknown;
	try {
		envelope = JSON.parse(raw);
	} catch {
		throw cliFailure({ stdout: raw, rawResponseFile });
	}
	if (!envelope || typeof envelope !== "object" || Array.isArray(envelope))
		throw cliFailure({ stdout: raw, rawResponseFile }, envelope);
	const result = envelope as Record<string, unknown>;
	if (result.resultType !== undefined && result.resultType !== "complete")
		throw cliFailure({ stdout: raw, rawResponseFile }, result);
	if (
		Object.keys(result).some(
			(key) =>
				![
					"resultType",
					"content",
					"structuredContent",
					"isError",
					"_meta",
				].includes(key),
		)
	)
		throw cliFailure({ stdout: raw, rawResponseFile }, result);
	// rawRequest returns the MCP result, not a JSON-RPC transport envelope.
	if (
		result.isError ||
		(result.isError !== undefined && result.isError !== false)
	) {
		const meta = result._meta as Record<string, unknown> | undefined;
		const detail =
			result.structuredContent && typeof result.structuredContent === "object"
				? (result.structuredContent as Record<string, unknown>)
				: result;
		throw cliFailure(
			{ stdout: raw, rawResponseFile },
			{
				...detail,
				...(meta?.["tedix/error"] as Record<string, unknown> | undefined),
				traceId: meta?.["com.tedix/traceId"] ?? detail.traceId,
			},
		);
	}
	const candidates: ManagedResult[] = [];
	if (result.structuredContent !== undefined) {
		if (!isManagedResult(result.structuredContent))
			throw cliFailure(
				{ stdout: raw, rawResponseFile },
				result.structuredContent,
			);
		candidates.push(result.structuredContent);
	}
	if (result.content !== undefined) {
		if (!Array.isArray(result.content))
			throw cliFailure({ stdout: raw, rawResponseFile }, result);
		for (const block of result.content) {
			if (!block || block.type !== "text" || typeof block.text !== "string")
				throw cliFailure({ stdout: raw, rawResponseFile }, result);
			let parsed: unknown;
			try {
				parsed = JSON.parse(block.text);
			} catch {
				continue;
			}
			if (!isManagedResult(parsed))
				throw cliFailure({ stdout: raw, rawResponseFile }, parsed);
			candidates.push(parsed);
		}
	}
	const canonical = (value: ManagedResult) =>
		JSON.stringify(
			EVALUATION_RESULT_KEYS.map((key) =>
				key === "usage"
					? Object.entries(value.usage as object).sort(([a], [b]) =>
							a.localeCompare(b),
						)
					: value[key],
			),
		);
	if (
		!candidates.length ||
		candidates.some((value) => canonical(value) !== canonical(candidates[0]!))
	)
		throw cliFailure({ stdout: raw, rawResponseFile }, result);
	return parseManagedEvaluationEnvelope({ json: candidates[0]! });
}

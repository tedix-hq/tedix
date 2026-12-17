import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { stripControlChars } from "./terminal";

/**
 * Normalize and pretty-print the result of a `tedix code` gateway call.
 *
 * After the CLI unwraps the MCP envelope, the gateway's `code` tool returns an
 * object shaped like `{ executionId, result }`. For discovery calls `result` is
 * frequently a JSON *string* (an escaped array/object). An oversized result is
 * truncated by the gateway; current Tedix gateways return the structured
 * `__tedix_truncated` envelope from tedi-codemode-core.
 *
 * These helpers pull out the inner value, parse JSON strings back into
 * structured data, and surface truncation as `truncated: true` plus a
 * `truncationHint` so consumers can fail loudly instead of parsing a clipped
 * string into a silent empty result.
 *
 * Kept pure (no network) like `format.ts`. `normalizeCodeResult` never throws;
 * a truly unexpected failure is logged fail-soft (matching the `console.error`
 * diagnostic convention in sibling files) and the raw value is passed through.
 * The envelope contract is mirrored (not imported) from tedi-codemode-core so
 * this module stays self-contained, like its siblings.
 */

// Inlined locally to keep this module self-contained (mirrors sibling files).
export interface NormalizedCodeResult {
	executionId?: string;
	/** Bounded canonical join keys returned by the gateway, when present. */
	resultIdentity?: unknown;
	/** Bounded inner Code Mode logs returned by the gateway, when present. */
	logs?: unknown;
	/**
	 * Inner tool calls that failed while the program still returned a value.
	 * Inner calls return `{ ok: false }` instead of throwing, so a program's own
	 * projection can hide them; only this list proves the run was partial.
	 */
	failures?: CodeCallFailure[];
	value: unknown;
	/**
	 * Set when the gateway bounded the result — `value` is NOT trustworthy.
	 * With `handle` set the full value is retrievable; see `resolveCodeResult`.
	 */
	truncated?: boolean;
	/** The gateway kept the full result behind this handle; page it to read it. */
	handle?: CodeResultHandle;
	/** Estimated full result size in tokens, when the gateway reported it. */
	approxTokens?: number;
	truncationHint?: string;
}

export interface CodeCallFailure {
	tool: string;
	error?: string;
}

function innerFailures(raw: unknown): CodeCallFailure[] {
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

function handleEnvelope(value: unknown): CodeResultHandle | null {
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
function truncationEnvelope(value: unknown): {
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

export function normalizeCodeResult(raw: unknown): NormalizedCodeResult {
	try {
		let executionId: string | undefined;
		let candidate: unknown = raw;
		if (isRecord(raw) && "result" in raw) {
			candidate = raw.result;
			if (typeof raw.executionId === "string") executionId = raw.executionId;
		}

		let value: unknown = candidate;
		let truncated = false;
		let approxTokens: number | undefined;
		let truncationHint: string | undefined;
		let handle: CodeResultHandle | undefined;

		const envelope = truncationEnvelope(candidate);
		const handleRef = handleEnvelope(candidate);
		if (handleRef) {
			// The full value exists server-side; until a consumer pages it, the
			// preview is as untrustworthy as a truncation preview.
			truncated = true;
			handle = handleRef;
			value = handleRef.preview;
			if (
				isRecord(candidate) &&
				typeof candidate.approxTokens === "number" &&
				Number.isFinite(candidate.approxTokens)
			) {
				approxTokens = candidate.approxTokens;
			}
			truncationHint =
				isRecord(candidate) && typeof candidate.guidance === "string"
					? candidate.guidance
					: "Result kept behind a gateway handle; page it with discover.read_result.";
		} else if (envelope) {
			// Structural previews may be valid JSON but remain partial. Keep the
			// preview as a string so consumers holding `truncated: true` decide
			// what (if anything) to do with the partial payload.
			truncated = true;
			approxTokens = envelope.approxTokens;
			truncationHint = envelope.hint;
			value = envelope.preview;
		} else if (typeof candidate === "string") {
			try {
				value = JSON.parse(candidate);
			} catch {
				value = candidate;
			}
		}

		const out: NormalizedCodeResult = { value };
		if (executionId !== undefined) out.executionId = executionId;
		if (isRecord(raw) && "resultIdentity" in raw) {
			out.resultIdentity = raw.resultIdentity;
		}
		if (isRecord(raw) && "logs" in raw) out.logs = raw.logs;
		const failures = innerFailures(raw);
		if (failures.length > 0) out.failures = failures;
		if (truncated) out.truncated = true;
		if (handle) out.handle = handle;
		if (approxTokens !== undefined) out.approxTokens = approxTokens;
		if (truncationHint !== undefined) out.truncationHint = truncationHint;
		return out;
	} catch (error) {
		// Defensive: parsing untrusted gateway output must never crash the CLI.
		console.error("[code-result] failed to normalize code result:", error);
		return { value: raw };
	}
}

/** Runs one Code Mode program and returns the raw gateway payload. */
export type CodeRunner = (source: string) => Promise<unknown>;

/** Page size requested per `discover.read_result` call (chars of JSON). */
export const CODE_RESULT_HANDLE_PAGE_CHARS = 20_000;
const CODE_RESULT_HANDLE_MAX_CHARS = 10_000_000;

/**
 * Read a stored result by paging `discover.read_result`. The gateway bounds
 * each page, and the CLI caps how much JSON text it accumulates.
 */
export async function readCodeResultHandle(
	runCode: CodeRunner,
	handle: string,
	options: { pageChars?: number; maxPages?: number } = {},
): Promise<unknown> {
	const limit = Math.max(1, options.pageChars ?? CODE_RESULT_HANDLE_PAGE_CHARS);
	const maxPages = Math.max(1, options.maxPages ?? 10_000);
	const displayHandle = stripControlChars(handle);
	const parts: string[] = [];
	let totalChars = 0;
	let offset = 0;
	for (let page = 0; page < maxPages; page++) {
		const args = codeModeLiteral({ handle, offset, limit });
		const normalized = normalizeCodeResult(
			await runCode(`async () => await discover.read_result(${args})`),
		);
		if (normalized.truncated) {
			throw new Error(
				`result handle page at offset ${offset} did not fit the gateway budget${
					normalized.truncationHint
						? `: ${stripControlChars(normalized.truncationHint)}`
						: "."
				}`,
			);
		}
		const pageValue = normalized.value;
		if (!isRecord(pageValue)) {
			throw new Error(
				`discover.read_result returned an unexpected page shape at offset ${offset}`,
			);
		}
		if (
			pageValue.complete === true &&
			"value" in pageValue &&
			parts.length === 0
		) {
			return pageValue.value;
		}
		if (typeof pageValue.text !== "string") {
			throw new Error(
				`discover.read_result returned no text at offset ${offset}`,
			);
		}
		totalChars += pageValue.text.length;
		if (totalChars > CODE_RESULT_HANDLE_MAX_CHARS) {
			throw new Error(
				`result handle ${displayHandle} exceeds the CLI limit of ${CODE_RESULT_HANDLE_MAX_CHARS.toLocaleString("en-US")} JSON characters; narrow the projection or paginate`,
			);
		}
		parts.push(pageValue.text);
		if (typeof pageValue.nextOffset !== "number") {
			try {
				return JSON.parse(parts.join(""));
			} catch {
				throw new Error(
					`result handle ${displayHandle} did not reassemble into valid JSON`,
				);
			}
		}
		if (pageValue.nextOffset <= offset) {
			throw new Error(
				`discover.read_result did not advance past offset ${offset}`,
			);
		}
		offset = pageValue.nextOffset;
	}
	throw new Error(
		`result handle ${displayHandle} did not complete within ${maxPages} pages`,
	);
}

/**
 * Normalize a gateway payload and, when the gateway kept the result behind a
 * handle, page it back so `value` is the complete result. A plain truncation
 * envelope (no handle) stays `truncated: true` for the caller to handle.
 */
export async function resolveCodeResult(
	runCode: CodeRunner,
	raw: unknown,
): Promise<NormalizedCodeResult> {
	const normalized = normalizeCodeResult(raw);
	if (!normalized.handle) return normalized;
	const {
		handle,
		truncated: _truncated,
		truncationHint: _hint,
		...rest
	} = normalized;
	return { ...rest, value: await readCodeResultHandle(runCode, handle.handle) };
}

/**
 * Restore the gateway's execution envelope when an operator explicitly asks
 * for correlation metadata. The default remains the inner result value so
 * existing shell scripts and human output do not change.
 */
export function codeOutputValue(
	normalized: NormalizedCodeResult,
	includeMetadata: boolean,
): unknown {
	if (!includeMetadata) return normalized.value;
	return {
		...(normalized.executionId ? { executionId: normalized.executionId } : {}),
		result: normalized.value,
		...(normalized.resultIdentity !== undefined
			? { resultIdentity: normalized.resultIdentity }
			: {}),
		...(normalized.logs !== undefined ? { logs: normalized.logs } : {}),
		...(normalized.failures
			? { partial: true, failures: normalized.failures }
			: {}),
		...(normalized.truncated ? { truncated: true } : {}),
		...(normalized.approxTokens !== undefined
			? { approxTokens: normalized.approxTokens }
			: {}),
	};
}

const UNKNOWN_CAPABILITY_PATTERNS = [
	/\bnot exposed in the current gateway catalog\b/i,
	/\b[A-Za-z_$][\w$]* is not defined\b/i,
	/\bunknown tool\b/i,
	/\btool\s+(?:["'`][\w.$-]+["'`]\s+|[\w.$-]+\s+)?(?:is\s+)?not found\b/i,
	/\b(?:namespace|tool)\s+(?:["'`][\w.$-]+["'`]\s+|[\w.$-]+\s+)?(?:is\s+)?(?:missing|unknown|unavailable)\b/i,
	/\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)? is not a function\b/i,
];

const ORGANIZATION_QUALIFIED_NAMESPACE = /^[a-z0-9_]+_unified(?:_[a-z0-9_]+)?$/;

/**
 * Connect names a namespace differently depending on the target. A call for
 * one organization runs on that organization's gateway, whose names carry no
 * organization prefix (`work`); a call for every selected organization uses
 * `<organization>_unified_<app>`. A name copied from one kind of call is
 * undefined in the other, which reads as a namespace that comes and goes.
 */
function namespaceTargetNote(
	message: string,
	target: { organization?: string; everyOrganization?: boolean },
): string {
	const missing = /\b([A-Za-z_$][\w$]*) is not defined\b/.exec(message)?.[1];
	if (!missing) return "";
	const qualified = ORGANIZATION_QUALIFIED_NAMESPACE.test(missing);
	if (target.organization && qualified)
		return `\n\n"${missing}" is a name from a call without an organization target. This call ran for one organization (${target.organization}: from --organization, TEDIX_ORGANIZATION, or an external-agent identity), where namespaces have no organization prefix, for example work.update_work_item_specification.`;
	if (target.everyOrganization && !target.organization && !qualified)
		return `\n\nThis call ran for every selected organization, where namespaces are named <organization>_unified_<app>, for example acme_unified_tedix. Add --organization <id-or-slug> to use one organization's own names such as "${missing}".`;
	return "";
}

/** Add a gateway-native recovery path for likely namespace/tool mistakes. */
export function codeDiscoveryErrorMessage(
	message: string,
	target: {
		workspace?: string;
		organization?: string;
		url?: string;
		/** A Connect call with no organization target. */
		everyOrganization?: boolean;
	} = {},
): string {
	if (
		(message.includes("discover.search") &&
			!target.workspace &&
			!target.organization &&
			!target.url) ||
		!UNKNOWN_CAPABILITY_PATTERNS.some((pattern) => pattern.test(message))
	) {
		return message;
	}
	const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
	const flags = [
		target.workspace ? `-w ${quote(target.workspace)}` : "",
		target.organization ? `--organization ${quote(target.organization)}` : "",
		target.url ? `--url ${quote(target.url)}` : "",
	]
		.filter(Boolean)
		.join(" ");
	return `${message}${namespaceTargetNote(message, target)}\n\nGateway capability not found. Discover the exact callable, then use it verbatim:\n  tedix${flags ? ` ${flags}` : ""} code 'async () => await discover.search({ query: "namespace or tool name", limit: 3 })'\nInspect its input schema with discover.describe(callable), using the callable returned by search.`;
}

/**
 * Uniform, actionable message for a truncated Code Mode result — used by
 * consumers (e.g. `tedix work` board verbs) that must fail loudly instead of
 * parsing a clipped page into a silent empty result.
 */
export function truncationErrorMessage(
	normalized: Pick<NormalizedCodeResult, "approxTokens">,
): string {
	const size = normalized.approxTokens
		? ` (~${normalized.approxTokens.toLocaleString("en-US")} tokens)`
		: "";
	return `result truncated by gateway${size}: narrow the projection or paginate`;
}

function safeStringify(value: unknown, space?: number): string {
	try {
		const out = JSON.stringify(value, null, space);
		return out ?? String(value);
	} catch (error) {
		// Circular refs / BigInt etc. — degrade to a string instead of throwing.
		console.error("[code-result] failed to stringify code value:", error);
		return String(value);
	}
}

export function formatCodeValue(
	value: unknown,
	opts: { json: boolean },
): string {
	// A plain string prints raw in pretty mode (not JSON-quoted). In json mode
	// every value is emitted as parseable compact JSON.
	if (!opts.json && typeof value === "string") return value;
	return safeStringify(value, opts.json ? undefined : 2);
}

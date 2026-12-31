const MAX_RUN_ERROR = 300;

/** A summary shown on one line of a run page, with the full text in Details. */
export const RUN_ERROR_HEADLINE_LENGTH = 120;

/**
 * A Code Mode failure envelope: `"failures":[{"tool":"…","error":"…"}]`.
 * The envelope's own preamble (execution id, partial flag, result stub) is
 * diagnostics; the failed tool and its error are the reason.
 */
const FAILURES_ENVELOPE =
	/"failures"\s*:\s*\[\s*\{\s*"tool"\s*:\s*"([^"]+)"\s*,\s*"error"\s*:\s*"((?:[^"\\]|\\.)*)"/;

/**
 * Exception and transport framing a stored error carries but a person should
 * not read: `Error:`, `Uncaught TypeError:`, `McpToolError:`,
 * `MCP tool error:`, `NonRetryableError:` and friends.
 */
const ERROR_CLASS_PREFIX =
	/^(?:Uncaught\s+)?(?:[A-Za-z]*Error|MCP tool error)\s*:\s*/;

/** A leading machine code such as `BAD_REQUEST:` or `SERVICE_UNAVAILABLE:`. */
const ERROR_CODE_PREFIX = /^[A-Z][A-Z0-9_]{2,}:\s+/;

/** A whole reason that is only a machine code, such as `SERVICE_UNAVAILABLE`. */
const LONE_ERROR_CODE = /^[A-Z][A-Z0-9_]{2,}$/;

/** The platform's refusal marker, whose recorded text names internals. */
const TOOLS_REFUSED = /\bWORKFLOW_TOOLS_REFUSED\b|\bWorkflowToolsRefused\b/;

/** A credit stop. Its text goes on to list calls an agent may still make. */
const CREDITS_USED_UP =
	/\bmonthly_credit_limit_reached\b|month['’]s Tedix credits are used up/;

/** JSON fields that carry a human-readable reason, best first. */
const REASON_FIELDS = [
	"message",
	"error",
	"detail",
	"reason",
	"description",
] as const;

function unescapeJsonString(raw: string): string {
	try {
		return JSON.parse(`"${raw}"`) as string;
	} catch {
		return raw;
	}
}

/** `SERVICE_UNAVAILABLE` → `Service unavailable`; `BAD_REQUEST` → `Bad request`. */
function codeWords(code: string): string {
	const words = code.toLowerCase().replace(/_/g, " ").trim();
	return words ? words[0]!.toUpperCase() + words.slice(1) : words;
}

/**
 * A machine code as plain words when it is `SCREAMING_SNAKE`; a code without
 * underscores, such as `EACCES`, stays as recorded.
 */
function plainCode(code: string): string {
	return code.includes("_") ? codeWords(code) : code;
}

/** The first readable string under the reason fields of a parsed value. */
function reasonField(value: unknown, depth: number): string | null {
	if (depth > 5 || value === null || typeof value !== "object") return null;
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = reasonField(item, depth + 1);
			if (found) return found;
		}
		return null;
	}
	const record = value as Record<string, unknown>;
	for (const key of REASON_FIELDS) {
		const field = record[key];
		if (typeof field === "string" && field.trim()) return field.trim();
	}
	for (const nested of Object.values(record)) {
		const found = reasonField(nested, depth + 1);
		if (found) return found;
	}
	const code = record.code;
	return typeof code === "string" && /^[A-Za-z0-9_]+$/.test(code)
		? plainCode(code)
		: null;
}

/**
 * A reason out of JSON diagnostics: parse it when whole, otherwise scan the
 * raw text for the reason fields, which survives the stored preview's cut.
 */
function jsonReason(text: string): string | null {
	const start = text.indexOf("{");
	if (start < 0) return null;
	const tail = text.slice(start);
	try {
		const found = reasonField(JSON.parse(tail), 0);
		if (found) return found;
	} catch {
		// The stored preview cuts the JSON mid-object; scan the fields below.
	}
	for (const key of [...REASON_FIELDS, "code"] as const) {
		const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(
			tail,
		);
		if (match?.[1]) {
			const value = unescapeJsonString(match[1]);
			return key === "code" ? plainCode(value) : value;
		}
	}
	return null;
}

/** Drop a `{…}` diagnostics tail and stray braces from one line of text. */
function withoutJson(text: string): string {
	const brace = text.search(/\{\s*"/);
	return (brace >= 0 ? text.slice(0, brace) : text).trim();
}

/**
 * Strip framing until none is left: exception class names, `MCP tool error:`,
 * and a leading machine code. Loops because stored errors nest them
 * (`Error: McpToolError: MCP tool error: SERVICE_UNAVAILABLE: …`).
 */
function stripFraming(text: string): string {
	let out = text.trim();
	for (;;) {
		const next = out
			.replace(ERROR_CLASS_PREFIX, "")
			.replace(ERROR_CODE_PREFIX, "")
			.trim();
		if (next === out) return out;
		out = next;
	}
}

function recoveryAdvice(reason: string): string | null {
	const field =
		/Input validation failed: \(root\): Unrecognized key: "([\w.-]{1,64})"/.exec(
			reason,
		)?.[1];
	if (field)
		return `The tool rejected the field “${field}”. Ask the skill author to remove or rename it before retrying.`;
	if (/^[^\n:]{1,80} public list export missing:/i.test(reason))
		return "The catalog import could not find the public list. Ask the skill author to check how the importer reads the source site.";
	return null;
}

/**
 * One readable line from a stored run error: no exception class, no machine
 * code, no JSON diagnostics such as a trace id. Returns null when nothing
 * readable remains.
 */
export function plainRunErrorReason(
	error: string | null | undefined,
): string | null {
	const raw = error?.trim();
	if (!raw) return null;
	if (TOOLS_REFUSED.test(raw)) return "Access to a tool it needs was refused.";
	if (CREDITS_USED_UP.test(raw))
		return "There aren’t enough credits for this run. An organization owner can add credits in Billing.";
	const failure = FAILURES_ENVELOPE.exec(raw);
	if (failure) {
		const detail = stripFraming(
			withoutJson(unescapeJsonString(failure[2] ?? "")),
		);
		const reason =
			recoveryAdvice(detail) ??
			(LONE_ERROR_CODE.test(detail) ? plainCode(detail) : detail);
		return reason ? `${failure[1]} failed: ${reason}` : failure[1]!;
	}
	let text: string | null = null;
	if (raw.includes("{")) text = jsonReason(raw);
	if (!text) {
		const line = raw
			.split("\n")
			.map((part) => part.trim())
			.find((part) => part.length > 0);
		text = line ? withoutJson(stripFraming(line)) : null;
	}
	if (!text) {
		// The first line was only framing or a lone `{`; the reason, when the
		// text is JSON, was already read above.
		return null;
	}
	const advice = recoveryAdvice(text);
	if (advice) return advice;
	text = text.replace(/\s+/g, " ").trim();
	// Framing and braces alone, such as a lone `{` opening a JSON diagnostic,
	// are not a reason.
	if (!/[A-Za-z0-9]/.test(text)) return null;
	if (LONE_ERROR_CODE.test(text)) return plainCode(text);
	return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/**
 * One readable line from a stored run error. A failed tool call is stored as
 * a Code Mode JSON envelope whose first 300 characters are all preamble; name
 * the failed tool and its own error instead. `maxLength` bounds the result,
 * ellipsis included.
 */
export function summarizeRunError(
	error: string | null,
	maxLength = MAX_RUN_ERROR,
): string | null {
	const reason = plainRunErrorReason(error);
	if (!reason) return null;
	return reason.length > maxLength
		? `${reason.slice(0, maxLength - 1).trimEnd()}…`
		: reason;
}

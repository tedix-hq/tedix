import {
	HAS_DIGIT_RE,
	HAS_LETTER_RE,
	LONG_OPAQUE_SECRET_RE,
	SECRET_VALUE_PATTERNS,
	URL_BASIC_AUTH_RE,
} from "./payload-capture";

export const CURSOR_KEY_RE =
	/^(?:next|prev|previous)?_?(?:cursor|page_?token|continuation(?:_?token)?)$/i;

export function findHighConfidencePattern(text: string): string | null {
	URL_BASIC_AUTH_RE.lastIndex = 0;
	if (URL_BASIC_AUTH_RE.test(text)) return "URL basic authentication";
	for (const { name, pattern } of SECRET_VALUE_PATTERNS) {
		pattern.lastIndex = 0;
		if (pattern.test(text)) return name;
	}
	return null;
}

/**
 * Natural word segment: all-lowercase, TitleCase, short ALL-CAPS, or simple
 * brand CamelCase (e.g. `OpenAI`, `GitHub`). Rejects random mixed-case runs.
 */
const READABLE_WORD_SEGMENT_RE =
	/^(?:[a-z]{1,16}|[A-Z][a-z]{1,15}|[A-Z]{1,10}|[A-Z][a-z]{1,12}[A-Z][A-Za-z]{0,5})$/;
const DIGIT_SEGMENT_RE = /^[0-9]{1,12}$/;
/** Short uppercase alphanumeric invoice/reference code (e.g. `21A5D4E9`). */
const SHORT_UPPER_CODE_SEGMENT_RE = /^[A-Z0-9]{2,8}$/;

/**
 * A readable underscore- or hyphen-separated slug or structured document name
 * such as a copy key (`ui_invoice_ocr_latency_spiked_2_9_on_jun_7_...`),
 * product URL slug (`123456789-modern-outdoor-garden-table-with-six-chairs`),
 * or dated invoice filename (`2026-02-03_Gutschrift_OpenAI_21A5D4E9-0011-CN-01`):
 * at least six non-empty segments, at least two word segments, every segment a
 * natural word or digit run, with at most one short (<= 8 char) uppercase
 * alphanumeric reference code. Random base64/base62/hex tokens mix case or mix
 * letters and digits across chunks, so they never take this shape; provider-
 * prefixed keys are matched by the high-confidence patterns before this check.
 */
function isReadableWordSlug(candidate: string): boolean {
	const segments = candidate.split(/[_-]/);
	if (segments.length < 6) return false;
	let wordSegments = 0;
	let codeSegments = 0;
	for (const segment of segments) {
		if (!segment) return false;
		if (READABLE_WORD_SEGMENT_RE.test(segment)) {
			if (segment.length >= 2) wordSegments++;
			continue;
		}
		if (DIGIT_SEGMENT_RE.test(segment)) continue;
		if (SHORT_UPPER_CODE_SEGMENT_RE.test(segment)) {
			codeSegments++;
			if (codeSegments > 1) return false;
			continue;
		}
		return false;
	}
	return wordSegments >= 2;
}

/** Words that make a key secret-bearing when they end it (`accessToken`). */
const SECRET_KEY_WORDS = new Set([
	"apikey",
	"auth",
	"authorization",
	"bearer",
	"cookie",
	"credential",
	"passphrase",
	"passwd",
	"password",
	"pwd",
	"secret",
	"token",
]);
/** Qualifiers that make a trailing `key` secret-bearing (`api_key`). */
const SECRET_KEY_QUALIFIERS = new Set([
	"access",
	"api",
	"encryption",
	"private",
	"secret",
	"signing",
]);
/** A secret label written right before a value in text: `api_key=`, `"secret": "`. */
const SECRET_LABEL_RE =
	/(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|[_-]key|credentials?|auth(?:orization)?|cookie)["']?\s*[:=]\s*["']?$/i;

/** Whether an object key names a secret, judged by its last word. */
export function isSecretKey(key: string): boolean {
	if (CURSOR_KEY_RE.test(key)) return false;
	const words = key
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean)
		.map((word) => (word.length > 3 ? word.replace(/s$/, "") : word));
	const last = words.at(-1);
	if (!last) return false;
	if (SECRET_KEY_WORDS.has(last)) return true;
	return last === "key" && SECRET_KEY_QUALIFIERS.has(words.at(-2) ?? "");
}

function isOpaqueCandidate(candidate: string): boolean {
	return (
		HAS_LETTER_RE.test(candidate) &&
		HAS_DIGIT_RE.test(candidate) &&
		!isReadableWordSlug(candidate)
	);
}

function isLabeled(text: string, index: number): boolean {
	return SECRET_LABEL_RE.test(text.slice(Math.max(0, index - 40), index));
}

/**
 * Find a long opaque run. Outside secret context (`guarded` false) only a run
 * written right after a secret label counts.
 */
export function findOpaqueToken(text: string, guarded: boolean): string | null {
	LONG_OPAQUE_SECRET_RE.lastIndex = 0;
	for (const match of text.matchAll(LONG_OPAQUE_SECRET_RE)) {
		if (
			isOpaqueCandidate(match[0]) &&
			(guarded || isLabeled(text, match.index))
		)
			return "long opaque token";
	}
	return null;
}

/** JSON.parse discards overwritten properties; still check tokens lost during parsing. */
export function findOpaqueTokenLostInJson(
	text: string,
	parsed: unknown,
	guarded: boolean,
): string | null {
	const retained = new Set(JSON.stringify(parsed).match(LONG_OPAQUE_SECRET_RE));
	LONG_OPAQUE_SECRET_RE.lastIndex = 0;
	for (const match of text.matchAll(LONG_OPAQUE_SECRET_RE)) {
		if (
			!retained.has(match[0]) &&
			isOpaqueCandidate(match[0]) &&
			(guarded || isLabeled(text, match.index))
		)
			return "long opaque token";
	}
	return null;
}

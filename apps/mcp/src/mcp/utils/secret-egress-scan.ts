import {
	HAS_DIGIT_RE,
	HAS_LETTER_RE,
	LONG_OPAQUE_SECRET_RE,
	SECRET_VALUE_PATTERNS,
	URL_BASIC_AUTH_RE,
} from "./payload-capture";

/**
 * Secret scan for tool-call arguments before public egress.
 *
 * High-confidence patterns (bearer tokens, JWTs, provider-prefixed keys, URL
 * credentials) apply to every string and every object key. The broad "long
 * opaque token" check applies only in secret context: a value under a
 * secret-bearing key (`token`, `secret`, `password`, `api_key`, ...) or a run
 * written right after such a label in text (`api_key=...`, `"secret": "..."`).
 * Elsewhere a long random-looking string is an identifier (a Google Doc ID, a
 * vendor record ID), and blocking it would require allowlisting every vendor.
 * Within secret context the check is still skipped for content Tedix can
 * positively identify: base64 file bytes (by file signature, or a field the
 * tool schema or the argument shape declares as file content) and declared
 * pagination cursors, plus structured identifiers (full Git commit IDs, CMS
 * deploy job IDs) constrained by the exact schema pattern below, readable word
 * slugs and structured document filenames, and public JWK members in a JWKS.
 * JSON file text is scanned structurally; base64 that decodes to text is
 * scanned as that text.
 *
 * @module @tedix/mcp/secret-egress-scan
 */

type JsonSchema = Record<string, unknown>;

/**
 * Schema patterns whose values are structured identifiers, not credentials.
 * The tool must declare the identical pattern string and the value must match
 * it; every random part is a lowercase hex UUID or Git commit ID.
 */
export const EXEMPT_IDENTIFIER_PATTERNS = [
	// Full Git commit ID.
	"^[a-f0-9]{40}$",
	// CMS theme deploy job: cms-<site uuid>-e<restore epoch>-v<bundle version>[-s<commit>].
	"^cms-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-e[0-9]{1,16}-v[1-9][0-9]{0,15}(?:-s[a-f0-9]{40})?$",
] as const;

const FILE_CONTENT_KEYS = new Set([
	"base64",
	"bytes",
	"content",
	"contents",
	"data",
	"file",
	"filecontent",
	"filedata",
]);
const FILE_METADATA_KEYS = new Set([
	"contenttype",
	"filename",
	"mediatype",
	"mimetype",
	"mime_type",
	"name",
]);
const CURSOR_KEY_RE =
	/^(?:next|prev|previous)?_?(?:cursor|page_?token|continuation(?:_?token)?)$/i;
const DATA_URL_RE = /^data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const WHITESPACE_RE = /\s+/g;
/** Undeclared binary of this size is file content, not a credential. */
const MIN_UNSIGNED_BINARY_BYTES = 512;

/** Leading bytes of common upload formats. */
const FILE_SIGNATURES: readonly (readonly number[])[] = [
	[0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
	[0x89, 0x50, 0x4e, 0x47], // PNG
	[0xff, 0xd8, 0xff], // JPEG
	[0x47, 0x49, 0x46, 0x38], // GIF8
	[0x50, 0x4b, 0x03, 0x04], // ZIP, docx, xlsx, pptx
	[0x1f, 0x8b], // gzip
	[0x52, 0x49, 0x46, 0x46], // RIFF (WebP, WAV)
	[0x49, 0x49, 0x2a, 0x00], // TIFF little-endian
	[0x4d, 0x4d, 0x00, 0x2a], // TIFF big-endian
	[0xd0, 0xcf, 0x11, 0xe0], // legacy Office
];

type StringRole = "plain" | "file" | "cursor" | "jwk";

const PUBLIC_JWK_MEMBERS = new Set([
	"kty",
	"crv",
	"x",
	"y",
	"n",
	"e",
	"kid",
	"alg",
	"use",
]);

function isPublicJwk(value: Record<string, unknown>): boolean {
	const member = (key: string) =>
		typeof value[key] === "string" && /^[A-Za-z0-9_-]+$/.test(value[key]);
	if (value.kty === "RSA") return member("n") && member("e");
	if (value.kty === "EC")
		return typeof value.crv === "string" && member("x") && member("y");
	if (value.kty === "OKP") return typeof value.crv === "string" && member("x");
	return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asSchema(value: unknown): JsonSchema | undefined {
	return isRecord(value) ? value : undefined;
}

/** Subschemas a value may match: the schema itself plus its combinators. */
function schemaVariants(schema: JsonSchema | undefined): JsonSchema[] {
	if (!schema) return [];
	const variants = [schema];
	for (const key of ["anyOf", "oneOf", "allOf"]) {
		const list = schema[key];
		if (Array.isArray(list)) {
			for (const entry of list) {
				const sub = asSchema(entry);
				if (sub) variants.push(...schemaVariants(sub));
			}
		}
	}
	return variants;
}

function propertySchema(
	schema: JsonSchema | undefined,
	key: string,
): JsonSchema | undefined {
	for (const variant of schemaVariants(schema)) {
		const properties = asSchema(variant.properties);
		const property = asSchema(properties?.[key]);
		if (property) return property;
	}
	return undefined;
}

function itemSchema(schema: JsonSchema | undefined): JsonSchema | undefined {
	for (const variant of schemaVariants(schema)) {
		const items = asSchema(variant.items);
		if (items) return items;
	}
	return undefined;
}

function declaresBinary(schema: JsonSchema | undefined): boolean {
	return schemaVariants(schema).some(
		(variant) =>
			variant.format === "binary" ||
			variant.format === "byte" ||
			variant.contentEncoding === "base64" ||
			typeof variant.contentMediaType === "string",
	);
}

/** A file object: one content field next to a filename or media type. */
function isFileShaped(parent: Record<string, unknown>): boolean {
	const keys = Object.keys(parent).map((key) => key.toLowerCase());
	return (
		keys.some((key) => FILE_CONTENT_KEYS.has(key)) &&
		keys.some((key) => FILE_METADATA_KEYS.has(key))
	);
}

function decodeBase64(value: string): Uint8Array | null {
	const compact = value.replace(DATA_URL_RE, "").replace(WHITESPACE_RE, "");
	if (compact.length < 4 || compact.length % 4 === 1) return null;
	let normalized: string;
	if (BASE64_RE.test(compact)) normalized = compact;
	else if (BASE64URL_RE.test(compact))
		normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
	else return null;
	normalized = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
	try {
		const binary = atob(normalized);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes;
	} catch {
		return null;
	}
}

function hasFileSignature(bytes: Uint8Array): boolean {
	return FILE_SIGNATURES.some((signature) =>
		signature.every((byte, index) => bytes[index] === byte),
	);
}

/** UTF-8 text without control characters other than tab and newlines. */
function decodeText(bytes: Uint8Array): string | null {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
			bytes,
		);
	} catch {
		return null;
	}
	// oxlint-disable-next-line no-control-regex -- detects binary bytes
	return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)
		? null
		: text;
}

function findHighConfidencePattern(text: string): string | null {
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
function isSecretKey(key: string): boolean {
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
function findOpaqueToken(text: string, guarded: boolean): string | null {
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

function scanString(
	value: string,
	role: StringRole,
	guarded: boolean,
): string | null {
	const highConfidence = findHighConfidencePattern(value);
	if (highConfidence) return highConfidence;
	if (!findOpaqueToken(value, true)) return null;
	const opaque = () => findOpaqueToken(value, guarded);
	// CMS files carry JSON as text; preserve JWK context instead of scanning
	// each public coordinate as an unrelated opaque token.
	if (/^\s*[\[{]/.test(value)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			return opaque();
		}
		const found = scan(parsed, undefined, "plain", undefined, guarded);
		if (found) return found;
		// JSON.parse discards overwritten duplicate properties. Any opaque
		// token lost during parsing must still be refused in the original file.
		const retained = new Set(
			JSON.stringify(parsed).match(LONG_OPAQUE_SECRET_RE),
		);
		LONG_OPAQUE_SECRET_RE.lastIndex = 0;
		for (const match of value.matchAll(LONG_OPAQUE_SECRET_RE)) {
			if (
				!retained.has(match[0]) &&
				isOpaqueCandidate(match[0]) &&
				(guarded || isLabeled(value, match.index))
			)
				return "long opaque token";
		}
		return null;
	}

	const bytes = decodeBase64(value);
	if (!bytes) return opaque();
	// File signatures identify uploads wherever they appear.
	if (hasFileSignature(bytes)) return null;
	const text = decodeText(bytes);
	if (role === "cursor") {
		// A declared cursor is opaque by design; still reject a credential
		// hidden inside its decoded form.
		return text === null ? null : findHighConfidencePattern(text);
	}
	if (role === "file") {
		if (text !== null) return scanString(text, "plain", guarded);
		return bytes.length >= MIN_UNSIGNED_BINARY_BYTES ? null : opaque();
	}
	return opaque();
}

function scan(
	value: unknown,
	schema: JsonSchema | undefined,
	role: StringRole,
	returned: ReadonlySet<string> | undefined,
	guarded: boolean,
): string | null {
	if (typeof value === "string") {
		// A value this same tool returned earlier in the execution is its own
		// round-trip reference (a product ref, order ID or cursor), not a
		// credential leaving Tedix. Provider-shaped secrets are still rejected.
		if (returned?.has(value)) return findHighConfidencePattern(value);
		// Only an exact schema constraint exempts a structured identifier from
		// the opaque-token heuristic; a field name alone cannot exempt credentials.
		const exempt = EXEMPT_IDENTIFIER_PATTERNS.find((pattern) =>
			schemaVariants(schema).some(
				(variant) => variant.type === "string" && variant.pattern === pattern,
			),
		);
		if (exempt && new RegExp(exempt).test(value)) {
			return findHighConfidencePattern(value);
		}
		return scanString(value, role, guarded);
	}
	if (Array.isArray(value)) {
		const items = itemSchema(schema);
		for (const item of value) {
			const found = scan(
				item,
				items,
				role === "file" || role === "jwk" ? role : "plain",
				returned,
				guarded,
			);
			if (found) return found;
		}
		return null;
	}
	if (!isRecord(value)) return null;
	const fileShaped = isFileShaped(value);
	const publicJwk = role === "jwk" && isPublicJwk(value);
	// Inside a JWK every member other than a public key member is key material.
	const jwk = role === "jwk" && typeof value.kty === "string";
	for (const [key, child] of Object.entries(value)) {
		const keyFinding =
			findHighConfidencePattern(key) ?? findOpaqueToken(key, guarded);
		if (keyFinding) return keyFinding;
		const childSchema = propertySchema(schema, key);
		if (publicJwk && PUBLIC_JWK_MEMBERS.has(key) && typeof child === "string") {
			const found = findHighConfidencePattern(child);
			if (found) return found;
			continue;
		}
		const childGuarded = guarded || jwk || isSecretKey(key);
		let childRole: StringRole = "plain";
		const lowerKey = key.toLowerCase();
		if (
			declaresBinary(childSchema) ||
			((fileShaped || role === "file") && FILE_CONTENT_KEYS.has(lowerKey)) ||
			(role === "file" && lowerKey === "parts")
		) {
			childRole = "file";
		} else if (CURSOR_KEY_RE.test(key) && childSchema) {
			childRole = "cursor";
		} else if (key === "keys" && Array.isArray(child)) {
			childRole = "jwk";
		}
		const found = scan(child, childSchema, childRole, returned, childGuarded);
		if (found) return found;
	}
	return null;
}

/**
 * Return the first secret pattern in tool-call arguments, or null.
 * `inputSchema` is the tool's JSON Schema; it marks binary fields
 * (`format: binary|byte`, `contentEncoding: base64`, `contentMediaType`) and
 * declares cursor fields.
 */
export function findSecretValuePattern(
	value: unknown,
	inputSchema?: Record<string, unknown>,
	returnedValues?: ReadonlySet<string>,
): string | null {
	return scan(value, inputSchema, "plain", returnedValues, false);
}

const MAX_RETURNED_VALUES = 2000;
const MAX_RETURNED_VALUE_CHARS = 4096;
const MAX_RETURN_WALK_DEPTH = 12;

/**
 * Collect the strings a tool result contains that the opaque-token check would
 * flag, so the same tool may be given them back later in one execution. Only
 * flagged strings are kept: everything else already passes, and the set stays
 * small. Provider-shaped secrets are never kept.
 */
export function collectReturnedOpaqueValues(
	result: unknown,
	into: Set<string>,
	depth = 0,
): void {
	if (into.size >= MAX_RETURNED_VALUES || depth > MAX_RETURN_WALK_DEPTH) return;
	if (typeof result === "string") {
		if (
			result.length <= MAX_RETURNED_VALUE_CHARS &&
			findOpaqueToken(result, true) &&
			!findHighConfidencePattern(result)
		)
			into.add(result);
		return;
	}
	if (Array.isArray(result)) {
		for (const item of result)
			collectReturnedOpaqueValues(item, into, depth + 1);
		return;
	}
	if (!isRecord(result)) return;
	for (const child of Object.values(result))
		collectReturnedOpaqueValues(child, into, depth + 1);
}

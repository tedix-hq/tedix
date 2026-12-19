import {
	decodeBase64,
	decodeText,
	FILE_CONTENT_KEYS,
	hasFileSignature,
	isFileShaped,
	MIN_UNSIGNED_BINARY_BYTES,
} from "./secret-egress-files";
import {
	CURSOR_KEY_RE,
	findHighConfidencePattern,
	findOpaqueToken,
	findOpaqueTokenLostInJson,
	isSecretKey,
} from "./secret-egress-patterns";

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
		return found ?? findOpaqueTokenLostInJson(value, parsed, guarded);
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

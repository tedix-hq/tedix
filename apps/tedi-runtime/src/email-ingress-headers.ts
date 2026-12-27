import { base64Bytes } from "./base64-bytes";

type HeaderMap = Map<string, string[]>;

export function normaliseEmail(value: string): string {
	return value.trim().toLowerCase();
}

export function parseReferences(value: string | null): string[] {
	if (!value) return [];
	return [
		...new Set(
			value
				.split(/\s+/)
				.map((part) => part.trim())
				.filter(Boolean),
		),
	];
}

export function decodeMimeHeader(value: string): string {
	const joinedEncodedWords = value.replace(
		/(=\?[^?]+\?[bqBQ]\?[^?]+\?=)(?:[ \t]*\r?\n)?[ \t]+(?==\?[^?]+\?[bqBQ]\?[^?]+\?=)/g,
		"$1",
	);
	return joinedEncodedWords.replace(
		/=\?([^?]+)\?([bqBQ])\?([^?]+)\?=/g,
		(_match, charsetRaw: string, encodingRaw: string, data: string) => {
			const charset = charsetRaw.toLowerCase();
			const encoding = encodingRaw.toUpperCase();
			try {
				const bytes =
					encoding === "B"
						? base64Bytes(data)
						: decodeQuotedPrintableHeader(data);
				return new TextDecoder(charset).decode(bytes);
			} catch {
				try {
					const bytes =
						encoding === "B"
							? base64Bytes(data)
							: decodeQuotedPrintableHeader(data);
					return new TextDecoder("utf-8").decode(bytes);
				} catch {
					return data;
				}
			}
		},
	);
}

function decodeQuotedPrintableHeader(value: string): Uint8Array {
	const bytes: number[] = [];
	for (let i = 0; i < value.length; i += 1) {
		const char = value[i];
		if (char === "_") {
			bytes.push(0x20);
			continue;
		}
		if (char === "=" && /^[0-9a-fA-F]{2}$/.test(value.slice(i + 1, i + 3))) {
			bytes.push(Number.parseInt(value.slice(i + 1, i + 3), 16));
			i += 2;
			continue;
		}
		bytes.push(char?.charCodeAt(0) ?? 0);
	}
	return new Uint8Array(bytes);
}

interface EmailRecipientPayload {
	email: string;
	name?: string;
}

export function extractEmailRecipient(
	value: string | null | undefined,
): EmailRecipientPayload {
	const decoded = decodeMimeHeader(value ?? "").trim();
	const bracketMatch = decoded.match(/<([^<>]+)>/);
	const candidate = (bracketMatch?.[1] ?? decoded.split(",")[0] ?? "").trim();
	const emailMatch = candidate.match(/[^\s<>"]+@[^\s<>"]+/);
	const email = normaliseEmail(emailMatch?.[0] ?? candidate);
	const rawName = bracketMatch
		? decoded.slice(0, bracketMatch.index).trim()
		: decoded.replace(emailMatch?.[0] ?? "", "").trim();
	const name = rawName
		.replace(/^"+|"+$/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return name ? { email, name } : { email };
}

export function extractEmailRecipients(
	value: string | null | undefined,
): EmailRecipientPayload[] {
	return splitAddressHeader(value ?? "")
		.map(extractEmailRecipient)
		.filter((recipient) => recipient.email.length > 0);
}

// Split before decoding: an encoded display name such as
// =?UTF-8?Q?Doe=2C_John?= must stay one address once decoded.
function splitAddressHeader(value: string): string[] {
	const decoded = value.trim();
	if (!decoded) return [];
	const parts: string[] = [];
	let current = "";
	let inQuote = false;
	let angleDepth = 0;
	for (const char of decoded) {
		if (char === '"') inQuote = !inQuote;
		if (!inQuote && char === "<") angleDepth += 1;
		if (!inQuote && char === ">") angleDepth = Math.max(0, angleDepth - 1);
		if (!inQuote && angleDepth === 0 && char === ",") {
			if (current.trim()) parts.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

function normalizeHeaderName(value: string): string {
	return value.trim().toLowerCase();
}

function parseHeaderBlock(value: string): HeaderMap {
	const headers: HeaderMap = new Map();
	let currentName: string | null = null;
	for (const rawLine of value.split(/\r?\n/)) {
		if (/^[\t ]/.test(rawLine) && currentName) {
			const values = headers.get(currentName);
			if (values?.length) values[values.length - 1] += ` ${rawLine.trim()}`;
			continue;
		}
		const separator = rawLine.indexOf(":");
		if (separator === -1) continue;
		currentName = normalizeHeaderName(rawLine.slice(0, separator));
		const next = rawLine.slice(separator + 1).trim();
		headers.set(currentName, [...(headers.get(currentName) ?? []), next]);
	}
	return headers;
}

export function getHeader(headers: HeaderMap, name: string): string | null {
	return headers.get(normalizeHeaderName(name))?.[0] ?? null;
}

export function createEmailHeaderReader(
	headers: Pick<Headers, "get"> | undefined,
	rawBody: string,
): (name: string) => string | null {
	const rawHeaders = parseRawPart(rawBody).headers;
	return (name: string) => headers?.get(name) ?? getHeader(rawHeaders, name);
}

/**
 * Identifies one message across the sender's retries. Each attempt adds its own
 * transport headers, so only what the sender wrote goes in.
 */
export async function inboundDeliveryKey(
	recipient: string,
	rawBody: string,
): Promise<string> {
	const { headers, body } = parseRawPart(rawBody);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			JSON.stringify([
				normaliseEmail(recipient),
				...["message-id", "date", "from", "subject"].map(
					(name) => getHeader(headers, name) ?? null,
				),
				body,
			]),
		),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export function parseRawPart(value: string): {
	headers: HeaderMap;
	body: string;
} {
	const match = value.match(/\r?\n\r?\n/);
	if (match?.index == null) {
		return { headers: new Map(), body: value };
	}
	return {
		headers: parseHeaderBlock(value.slice(0, match.index)),
		body: value.slice(match.index + match[0].length),
	};
}

function stripQuotes(value: string): string {
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1).replace(/\\(.)/g, "$1");
	}
	return trimmed;
}

function decodeHeaderParameter(value: string): string {
	const stripped = stripQuotes(value);
	const encoded = stripped.match(/^([^']*)'[^']*'(.*)$/);
	if (encoded) {
		try {
			return decodeURIComponent(encoded[2] ?? "");
		} catch {
			return encoded[2] ?? stripped;
		}
	}
	return decodeMimeHeader(stripped);
}

export function parseStructuredHeader(value: string | null): {
	value: string;
	params: Record<string, string>;
} {
	if (!value) return { value: "", params: {} };
	const parts: string[] = [];
	let current = "";
	let quote: string | undefined;
	let escaped = false;
	for (const char of value) {
		if (escaped) {
			escaped = false;
		} else if (quote && char === "\\") {
			escaped = true;
		} else if (char === '"' || char === "'") {
			quote = quote === char ? undefined : (quote ?? char);
		} else if (char === ";" && !quote) {
			parts.push(current.trim());
			current = "";
			continue;
		}
		current += char;
	}
	parts.push(current.trim());
	const params: Record<string, string> = {};
	for (const part of parts.slice(1)) {
		const separator = part.indexOf("=");
		if (separator === -1) continue;
		const name = part.slice(0, separator).trim().toLowerCase();
		params[name] = decodeHeaderParameter(part.slice(separator + 1));
	}
	return { value: (parts[0] ?? "").toLowerCase(), params };
}

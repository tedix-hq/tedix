const MAX_MIME_DEPTH = 12;

type HeaderMap = Map<string, string[]>;

export interface ParsedEmailAttachment {
	filename?: string;
	contentType?: string;
	size?: number;
	r2Key?: string;
	contentId?: string;
	disposition?: string;
}

export interface ParsedInboundEmail {
	text: string;
	html?: string;
	attachments: ParsedEmailAttachment[];
	attachmentParts: ParsedEmailAttachmentPart[];
}

interface ParsedEmailAttachmentPart extends ParsedEmailAttachment {
	bytes: Uint8Array;
}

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
						? Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
						: decodeQuotedPrintableHeader(data);
				return new TextDecoder(charset).decode(bytes);
			} catch {
				try {
					const bytes =
						encoding === "B"
							? Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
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

function decodeQuotedPrintableText(value: string, charset?: string): string {
	const withoutSoftBreaks = value.replace(/=\r?\n/g, "");
	const encoder = new TextEncoder();
	const bytes: number[] = [];
	for (let i = 0; i < withoutSoftBreaks.length; i += 1) {
		const char = withoutSoftBreaks[i];
		if (
			char === "=" &&
			/^[0-9a-fA-F]{2}$/.test(withoutSoftBreaks.slice(i + 1, i + 3))
		) {
			bytes.push(Number.parseInt(withoutSoftBreaks.slice(i + 1, i + 3), 16));
			i += 2;
			continue;
		}
		bytes.push(...encoder.encode(char ?? ""));
	}
	return decodeCharset(new Uint8Array(bytes), charset);
}

/** Decode with the declared MIME charset, falling back to UTF-8 for unknown labels. */
function decodeCharset(bytes: Uint8Array, charset?: string): string {
	try {
		return new TextDecoder(charset?.trim() || "utf-8").decode(bytes);
	} catch {
		return new TextDecoder("utf-8").decode(bytes);
	}
}

function decodeQuotedPrintableBytes(value: string): Uint8Array {
	const withoutSoftBreaks = value.replace(/=\r?\n/g, "");
	const bytes: number[] = [];
	for (let i = 0; i < withoutSoftBreaks.length; i += 1) {
		const char = withoutSoftBreaks[i];
		if (
			char === "=" &&
			/^[0-9a-fA-F]{2}$/.test(withoutSoftBreaks.slice(i + 1, i + 3))
		) {
			bytes.push(Number.parseInt(withoutSoftBreaks.slice(i + 1, i + 3), 16));
			i += 2;
			continue;
		}
		bytes.push((char?.charCodeAt(0) ?? 0) & 0xff);
	}
	return new Uint8Array(bytes);
}

export interface EmailRecipientPayload {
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

function decodeHtmlEntities(value: string): string {
	// `&amp;` is decoded last so `&amp;#61;` stays the literal text `&#61;`.
	return value
		.replace(/&#x3d;/gi, "=")
		.replace(/&#61;/g, "=")
		.replaceAll("&amp;", "&");
}

function hasQuotedPrintableTransferEncoding(value: string): boolean {
	return /^content-transfer-encoding:\s*quoted-printable\b/im.test(value);
}

function decodeEmailText(
	value: string,
	options: { quotedPrintable?: boolean } = {},
): string {
	const decoded = options.quotedPrintable
		? decodeQuotedPrintableText(value)
		: value.replace(/=\r?\n/g, "");
	return decodeHtmlEntities(decoded);
}

function stripMessageHeaders(value: string): string {
	const match = value.match(/\r?\n\r?\n/);
	if (match?.index == null) return value;
	return value.slice(match.index + match[0].length);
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

function getHeader(headers: HeaderMap, name: string): string | null {
	return headers.get(normalizeHeaderName(name))?.[0] ?? null;
}

export function createEmailHeaderReader(
	headers: Pick<Headers, "get"> | undefined,
	rawBody: string,
): (name: string) => string | null {
	const rawHeaders = parseRawPart(rawBody).headers;
	return (name: string) => headers?.get(name) ?? getHeader(rawHeaders, name);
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

function parseStructuredHeader(value: string | null): {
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

function splitMultipartBody(body: string, boundary: string): string[] {
	const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const delimiter = new RegExp(
		`(?:^|\\r?\\n)--${escapedBoundary}(--)?[\\t ]*(?=\\r?\\n|$)`,
		"g",
	);
	const parts: string[] = [];
	let partStart: number | undefined;
	for (const match of body.matchAll(delimiter)) {
		// The newline before a delimiter belongs to it, not to the part body.
		if (partStart !== undefined) parts.push(body.slice(partStart, match.index));
		if (match[1]) return parts.filter((part) => part.trim().length > 0);
		partStart = match.index + match[0].length;
		if (body[partStart] === "\r") partStart += 2;
		else if (body[partStart] === "\n") partStart += 1;
	}
	if (partStart !== undefined) parts.push(body.slice(partStart));
	return parts.filter((part) => part.trim().length > 0);
}

function decodeBase64Bytes(value: string): Uint8Array {
	const cleaned = value.replace(/\s+/g, "");
	try {
		return Uint8Array.from(atob(cleaned), (char) => char.charCodeAt(0));
	} catch {
		return new TextEncoder().encode(value);
	}
}

function decodePartText(
	body: string,
	transferEncoding: string | null,
	charset: string | undefined,
): string {
	const encoding = (transferEncoding ?? "").trim().toLowerCase();
	if (encoding === "quoted-printable") {
		return decodeQuotedPrintableText(body, charset);
	}
	if (encoding === "base64") {
		return decodeCharset(decodeBase64Bytes(body), charset);
	}
	return body;
}

function decodePartBytes(
	body: string,
	transferEncoding: string | null,
): Uint8Array {
	const encoding = (transferEncoding ?? "").trim().toLowerCase();
	if (encoding === "base64") return decodeBase64Bytes(body);
	if (encoding === "quoted-printable") return decodeQuotedPrintableBytes(body);
	return new TextEncoder().encode(body);
}

/**
 * Remove every `<tag ...>...</tag ...>` block in one linear pass, leaving an
 * unclosed block for the generic tag strip. Sender-controlled HTML must not
 * reach a lazy `<tag[\s\S]*?</tag>` regex, which rescans the remainder once
 * per unclosed opener.
 */
function stripHtmlElementBlocks(value: string, tag: string): string {
	const lower = value.toLowerCase();
	const open = `<${tag}`;
	const close = `</${tag}`;
	let output = "";
	let position = 0;
	for (;;) {
		const start = lower.indexOf(open, position);
		if (start === -1) return output + value.slice(position);
		const end = lower.indexOf(close, start + open.length);
		const endTag = end === -1 ? -1 : lower.indexOf(">", end + close.length);
		if (endTag === -1) return output + value.slice(position);
		output += `${value.slice(position, start)} `;
		position = endTag + 1;
	}
}

function htmlToText(value: string): string {
	return stripHtmlElementBlocks(
		stripHtmlElementBlocks(value, "style"),
		"script",
	)
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/p>/gi, " ")
		.replace(/<[^<>]+>/g, " ")
		.replace(/\u00a0/g, " ")
		.replace(/[ \t]+/g, " ")
		.replace(/\n\s+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function parseMimePart(
	rawPart: string,
	result: ParsedInboundEmail,
	depth = 0,
): void {
	if (depth > MAX_MIME_DEPTH) return;
	const { headers, body } = parseRawPart(rawPart);
	const contentType = parseStructuredHeader(getHeader(headers, "content-type"));
	const disposition = parseStructuredHeader(
		getHeader(headers, "content-disposition"),
	);
	const mediaType = contentType.value || "text/plain";
	const boundary = contentType.params.boundary;
	const transferEncoding = getHeader(headers, "content-transfer-encoding");

	if (mediaType.startsWith("multipart/") && boundary) {
		for (const child of splitMultipartBody(body, boundary)) {
			parseMimePart(child, result, depth + 1);
		}
		return;
	}

	const filename =
		disposition.params.filename ??
		disposition.params["filename*"] ??
		contentType.params.name ??
		contentType.params["name*"];
	const dispositionValue = disposition.value || undefined;
	const isAttachment =
		Boolean(filename) ||
		disposition.value === "attachment" ||
		(Boolean(disposition.value) &&
			disposition.value !== "inline" &&
			!mediaType.startsWith("text/"));

	if (!isAttachment && mediaType.startsWith("text/plain") && !result.text) {
		result.text = decodePartText(
			body,
			transferEncoding,
			contentType.params.charset,
		).trim();
		return;
	}

	if (!isAttachment && mediaType.startsWith("text/html") && !result.html) {
		result.html = decodePartText(
			body,
			transferEncoding,
			contentType.params.charset,
		).trim();
		return;
	}

	if (isAttachment || !mediaType.startsWith("text/")) {
		const bytes = decodePartBytes(body, transferEncoding);
		const metadata = {
			filename,
			contentType: mediaType || undefined,
			size: bytes.byteLength,
			contentId: getHeader(headers, "content-id")?.replace(/[<>]/g, ""),
			disposition: dispositionValue,
		};
		result.attachments.push(metadata);
		result.attachmentParts.push({ ...metadata, bytes });
	}
}

export function parseInboundEmail(rawBody: string): ParsedInboundEmail {
	const result: ParsedInboundEmail = {
		text: "",
		attachments: [],
		attachmentParts: [],
	};
	parseMimePart(rawBody, result);
	if (!result.text && result.html) result.text = htmlToText(result.html);
	if (!result.text) {
		result.text = decodeEmailText(stripMessageHeaders(rawBody), {
			quotedPrintable: hasQuotedPrintableTransferEncoding(rawBody),
		}).trim();
	}
	return result;
}

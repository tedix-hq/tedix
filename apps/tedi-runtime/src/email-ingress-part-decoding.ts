import { base64Bytes } from "./base64-bytes";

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

function decodeBase64Bytes(value: string): Uint8Array {
	const cleaned = value.replace(/\s+/g, "");
	try {
		return base64Bytes(cleaned);
	} catch {
		return new TextEncoder().encode(value);
	}
}

export function decodePartText(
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

export function decodePartBytes(
	body: string,
	transferEncoding: string | null,
): Uint8Array {
	const encoding = (transferEncoding ?? "").trim().toLowerCase();
	if (encoding === "base64") return decodeBase64Bytes(body);
	if (encoding === "quoted-printable") return decodeQuotedPrintableBytes(body);
	return new TextEncoder().encode(body);
}

function decodeHtmlEntities(value: string): string {
	// `&amp;` is decoded last so `&amp;#61;` stays the literal text `&#61;`.
	return value
		.replace(/&#x3d;/gi, "=")
		.replace(/&#61;/g, "=")
		.replaceAll("&amp;", "&");
}

function stripMessageHeaders(value: string): string {
	const match = value.match(/\r?\n\r?\n/);
	if (match?.index == null) return value;
	return value.slice(match.index + match[0].length);
}

export function decodeFallbackEmailText(rawBody: string): string {
	const body = stripMessageHeaders(rawBody);
	const quotedPrintable =
		/^content-transfer-encoding:\s*quoted-printable\b/im.test(rawBody);
	const decoded = quotedPrintable
		? decodeQuotedPrintableText(body)
		: body.replace(/=\r?\n/g, "");
	return decodeHtmlEntities(decoded).trim();
}

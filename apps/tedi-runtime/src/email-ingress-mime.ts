import {
	getHeader,
	parseRawPart,
	parseStructuredHeader,
} from "./email-ingress-headers";
import {
	decodeFallbackEmailText,
	decodePartBytes,
	decodePartText,
} from "./email-ingress-part-decoding";

const MAX_MIME_DEPTH = 12;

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
	if (!result.text) result.text = decodeFallbackEmailText(rawBody);
	return result;
}

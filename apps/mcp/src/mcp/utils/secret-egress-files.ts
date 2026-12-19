export const FILE_CONTENT_KEYS = new Set([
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
const DATA_URL_RE = /^data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const WHITESPACE_RE = /\s+/g;
/** Undeclared binary of this size is file content, not a credential. */
export const MIN_UNSIGNED_BINARY_BYTES = 512;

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

/** A file object: one content field next to a filename or media type. */
export function isFileShaped(parent: Record<string, unknown>): boolean {
	const keys = Object.keys(parent).map((key) => key.toLowerCase());
	return (
		keys.some((key) => FILE_CONTENT_KEYS.has(key)) &&
		keys.some((key) => FILE_METADATA_KEYS.has(key))
	);
}

export function decodeBase64(value: string): Uint8Array | null {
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

export function hasFileSignature(bytes: Uint8Array): boolean {
	return FILE_SIGNATURES.some((signature) =>
		signature.every((byte, index) => bytes[index] === byte),
	);
}

/** UTF-8 text without control characters other than tab and newlines. */
export function decodeText(bytes: Uint8Array): string | null {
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

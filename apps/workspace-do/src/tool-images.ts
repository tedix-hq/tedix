/**
 * Pictures an app step returns, so the chat can show them under the answer.
 * An app step result is app-authored data. Only base64 pictures whose bytes
 * match their declared type are taken, either in the MCP content shape
 * `{ type: "image", data, mimeType }` or as a `data:image/...;base64,` string.
 */

export interface ToolImage {
	mimeType: ToolImageMimeType;
	data: string;
}

type ToolImageMimeType =
	| "image/png"
	| "image/jpeg"
	| "image/webp"
	| "image/gif";

/** Base64 length of the largest picture shown inline (about 512 KB of bytes). */
export const MAX_TOOL_IMAGE_BASE64 = 700_000;
export const MAX_TOOL_IMAGES_PER_TURN = 4;
export const MAX_IMAGE_GENERATIONS_PER_TURN = 3;

const MAX_DEPTH = 6;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_URL = /^data:(image\/[a-z.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i;
/** The base64 start of each type's file signature. */
const SIGNATURES: Record<ToolImageMimeType, (data: string) => boolean> = {
	"image/png": (data) => data.startsWith("iVBORw0KGgo"),
	"image/jpeg": (data) => data.startsWith("/9j/"),
	"image/gif": (data) =>
		data.startsWith("R0lGODdh") || data.startsWith("R0lGODlh"),
	// "RIFF", four size bytes, then "WEBP": bytes 9 to 11 ("EBP") are "RUJQ".
	"image/webp": (data) =>
		data.startsWith("UklGR") && data.slice(12, 16) === "RUJQ",
};

function mimeType(value: string): ToolImageMimeType | undefined {
	const type = value.split(";", 1)[0]?.trim().toLowerCase();
	const normalized = type === "image/jpg" ? "image/jpeg" : type;
	return normalized && normalized in SIGNATURES
		? (normalized as ToolImageMimeType)
		: undefined;
}

function image(type: string, data: string): ToolImage | undefined {
	const mime = mimeType(type);
	if (
		!mime ||
		data.length > MAX_TOOL_IMAGE_BASE64 ||
		data.length % 4 !== 0 ||
		!BASE64.test(data) ||
		!SIGNATURES[mime](data)
	)
		return;
	return { mimeType: mime, data };
}

/** Pictures in an app step's result, in order, at most `limit`. */
export function findToolImages(
	value: unknown,
	limit = MAX_TOOL_IMAGES_PER_TURN,
): ToolImage[] {
	const found: ToolImage[] = [];
	const seen = new Set<string>();
	const visit = (node: unknown, depth: number) => {
		if (found.length >= limit || depth > MAX_DEPTH) return;
		let picture: ToolImage | undefined;
		if (typeof node === "string") {
			const match = DATA_URL.exec(node);
			if (match?.[1] && match[2]) picture = image(match[1], match[2]);
		} else if (Array.isArray(node)) {
			for (const item of node) visit(item, depth + 1);
		} else if (node && typeof node === "object") {
			const record = node as Record<string, unknown>;
			if (
				record.type === "image" &&
				typeof record.data === "string" &&
				typeof record.mimeType === "string"
			)
				picture = image(record.mimeType, record.data);
			else for (const item of Object.values(record)) visit(item, depth + 1);
		}
		if (picture && !seen.has(picture.data)) {
			seen.add(picture.data);
			found.push(picture);
		}
	};
	visit(value, 0);
	return found;
}

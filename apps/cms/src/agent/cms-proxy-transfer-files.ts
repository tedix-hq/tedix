import { createHash } from "node:crypto";

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const filePathPattern =
	/^(?:index\/[0-9]{6}\.ndjson|records\/(?:principal|block_type|block_type_version|collection|field|taxonomy_def|relation|byline_field|media_folder|media|term|byline|byline_field_value|byline_field_group_value|revision|entry|content_term|content_byline|content_reference|seo|menu|menu_item|widget_area|widget|section|redirect|comment|comment_reaction|setting)\/[0-9]{6}\.ndjson|media\/[0-9a-f]{64})$/;
const shaPattern = /^[0-9a-f]{64}$/;

export function requireFile(
	value: unknown,
): asserts value is { path: string; bytes: number; sha256: string } {
	if (!value || typeof value !== "object")
		throw new Error("Invalid file declaration");
	const file = value as Record<string, unknown>;
	if (
		typeof file.path !== "string" ||
		!filePathPattern.test(file.path) ||
		typeof file.bytes !== "number" ||
		!Number.isSafeInteger(file.bytes) ||
		file.bytes < 0 ||
		file.bytes > MAX_FILE_BYTES ||
		typeof file.sha256 !== "string" ||
		!shaPattern.test(file.sha256) ||
		(file.path.startsWith("media/") && file.path.slice(6) !== file.sha256)
	)
		throw new Error("Invalid or oversized file declaration");
}

export async function boundedBytes(
	response: Response,
	max: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const { length, body } = fileResponse(response, max);
	const reader = body.getReader();
	const bytes = new Uint8Array(length);
	const hasher = createHash("sha256");
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > length) throw new Error("File exceeded declared size");
			bytes.set(value, total - value.byteLength);
			hasher.update(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (total !== length) throw new Error("File truncated");
	if (hasher.digest("hex") !== response.headers.get("ETag")!.slice(1, -1))
		throw new Error("File SHA-256 mismatch");
	return bytes;
}

function fileResponse(
	response: Response,
	max: number,
	expected?: { bytes: number; sha256: string },
): { length: number; body: ReadableStream<Uint8Array> } {
	const declared = response.headers.get("Content-Length");
	const etag = response.headers.get("ETag");
	if (
		!declared ||
		!/^(0|[1-9][0-9]*)$/.test(declared) ||
		!etag ||
		!/^"[0-9a-f]{64}"$/.test(etag)
	) {
		throw new Error("Missing or invalid file integrity headers");
	}
	const length = Number(declared);
	if (
		!Number.isSafeInteger(length) ||
		length > max ||
		(expected && length !== expected.bytes)
	) {
		throw new Error("File size mismatch or limit exceeded");
	}
	if (expected && etag.slice(1, -1) !== expected.sha256)
		throw new Error("File ETag mismatch");
	if (!response.body) throw new Error("Empty file response");
	return { length, body: response.body };
}

export function verifiedFileStream(
	response: Response,
	expected: { bytes: number; sha256: string },
): { body: ReadableStream<Uint8Array>; assertVerified: () => void } {
	const { length, body } = fileResponse(response, MAX_FILE_BYTES, expected);
	const hasher = createHash("sha256");
	let total = 0;
	let verified = false;
	return {
		body: body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					total += chunk.byteLength;
					if (total > length) throw new Error("File exceeded declared size");
					hasher.update(chunk);
					controller.enqueue(chunk);
				},
				flush() {
					if (total !== length) throw new Error("File truncated");
					if (hasher.digest("hex") !== expected.sha256)
						throw new Error("File SHA-256 mismatch");
					verified = true;
				},
			}),
		),
		assertVerified() {
			if (!verified) throw new Error("Upload stream was not fully verified");
		},
	};
}

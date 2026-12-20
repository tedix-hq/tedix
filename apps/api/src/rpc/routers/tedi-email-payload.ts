import { type BaseContext, createError, ErrorCodes } from "../orpc";

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode(...bytes.slice(i, i + chunkSize));
	}
	return btoa(binary);
}

export async function readEmailObjectBytes(
	context: BaseContext,
	key: string,
	maxBytes: number,
): Promise<{
	bytes?: Uint8Array;
	contentType?: string | null;
	size?: number | null;
	truncated: boolean;
}> {
	const bucket = context.env.TEDI_R2_BUCKET;
	if (!bucket) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"TEDI_R2_BUCKET unavailable",
		);
	}
	const object = await bucket.get(key);
	if (!object) {
		throw createError(ErrorCodes.NOT_FOUND, "Stored email object not found");
	}
	const size = object.size ?? null;
	if (size != null && size > maxBytes) {
		return {
			contentType: object.httpMetadata?.contentType,
			size,
			truncated: true,
		};
	}
	const buffer = await object.arrayBuffer();
	const bytes = new Uint8Array(buffer);
	if (bytes.byteLength > maxBytes) {
		return {
			contentType: object.httpMetadata?.contentType,
			size: bytes.byteLength,
			truncated: true,
		};
	}
	return {
		bytes,
		contentType: object.httpMetadata?.contentType,
		size: size ?? bytes.byteLength,
		truncated: false,
	};
}

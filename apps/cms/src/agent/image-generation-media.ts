import { asRecord } from "@tedix/api-contract/utils/is-record";
import { callCmsRest } from "./cms-proxy-rest";
import type { CmsProxyContext } from "./cms-proxy-runtime";
import type {
	ImageGenerationAttachTarget,
	ImageGenerationWorkflowParams,
} from "./image-generation-types";
import { unwrapCmsToolResult } from "./tool-result";

function sanitizeFilenamePart(value: string): string {
	return value
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 90);
}

function mimeExtension(mimeType: string): string {
	if (mimeType.includes("jpeg") || mimeType.includes("jpg")) return "jpg";
	if (mimeType.includes("webp")) return "webp";
	return "png";
}

export function generatedImageFilename(
	params: ImageGenerationWorkflowParams,
	jobId: string,
	mimeType: string,
): string {
	const extension = mimeExtension(mimeType);
	return (
		params.filename ??
		`${sanitizeFilenamePart(params.title ?? params.prompt ?? "generated-image")}-${jobId.slice(0, 8)}.${extension}`
	);
}

function inferDimensions(bytes: Uint8Array, mimeType: string) {
	const byteAt = (index: number) => bytes[index] ?? 0;
	if (
		bytes.length >= 24 &&
		mimeType.includes("png") &&
		byteAt(0) === 0x89 &&
		byteAt(1) === 0x50 &&
		byteAt(2) === 0x4e &&
		byteAt(3) === 0x47
	) {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		return { width: view.getUint32(16), height: view.getUint32(20) };
	}

	if (
		bytes.length > 4 &&
		(mimeType.includes("jpeg") || mimeType.includes("jpg"))
	) {
		let offset = 2;
		while (offset + 9 < bytes.length) {
			if (byteAt(offset) !== 0xff) break;
			const marker = byteAt(offset + 1);
			const length = (byteAt(offset + 2) << 8) + byteAt(offset + 3);
			if (length < 2) break;
			if (
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf)
			) {
				return {
					height: (byteAt(offset + 5) << 8) + byteAt(offset + 6),
					width: (byteAt(offset + 7) << 8) + byteAt(offset + 8),
				};
			}
			offset += 2 + length;
		}
	}

	return {};
}

function base64ToBytes(base64: string): Uint8Array {
	const bin = atob(base64);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return bytes;
}

export function inspectGeneratedImage(base64: string, mimeType: string) {
	const bytes = base64ToBytes(base64);
	return {
		size: bytes.byteLength,
		dimensions: inferDimensions(bytes, mimeType),
	};
}

function extractMediaItem(uploaded: unknown): Record<string, unknown> {
	const record = asRecord(uploaded) ?? {};
	const item = asRecord(record.item);
	if (item && Object.keys(item).length > 0) return item;
	const dataItem = asRecord(asRecord(record.data)?.item);
	if (dataItem && Object.keys(dataItem).length > 0) return dataItem;
	return record;
}

/** Read and guard one image attachment; a lost write response must not be replayed. */
export async function attachGeneratedImage(
	ctx: CmsProxyContext,
	target: ImageGenerationAttachTarget,
	mediaValue: Record<string, unknown>,
) {
	const read = await callCmsRest(ctx, "content_get", {
		collection: target.collection,
		id: target.id,
		locale: target.locale,
	});
	const payload = asRecord(
		unwrapCmsToolResult(read, "CMS image attachment read"),
	);
	const current = asRecord(payload?.data);
	const item = asRecord(current?.item);
	if (
		typeof current?._rev !== "string" ||
		!current._rev ||
		typeof item?.id !== "string" ||
		!item.id
	) {
		throw new Error(
			"CMS image attachment read returned no canonical item and revision; content was not changed",
		);
	}
	const update: Record<string, unknown> = {
		collection: target.collection,
		id: item.id,
		_rev: current._rev,
		data: { [target.fieldName ?? "featured_image"]: mediaValue },
	};
	const storageKey = asRecord(mediaValue.meta)?.storageKey;
	if (target.updateSeoOgImage && typeof storageKey === "string" && storageKey)
		update.seo = { ogImage: storageKey };
	const result = await callCmsRest(ctx, "content_update", update);
	unwrapCmsToolResult(result, "CMS image attachment update");
	return result;
}

export function readUploadedImage(
	uploadResult: Parameters<typeof unwrapCmsToolResult>[0],
	fallback: { width?: number; height?: number; alt?: string; mimeType: string },
) {
	if (uploadResult.isError) {
		throw new Error(uploadResult.content[0]?.text ?? "Media upload failed");
	}
	const media = extractMediaItem(
		unwrapCmsToolResult(uploadResult, "CMS image upload"),
	);
	const mediaValue: Record<string, unknown> = {
		provider: "local",
		id: media.id,
		filename: media.filename,
		mimeType: media.mime_type ?? media.mimeType ?? fallback.mimeType,
		width: media.width ?? fallback.width,
		height: media.height ?? fallback.height,
		alt: media.alt ?? fallback.alt,
		caption: media.caption ?? undefined,
		meta: {
			storageKey: media.storage_key ?? media.storageKey,
			blurhash: media.blurhash ?? undefined,
			dominantColor: media.dominant_color ?? media.dominantColor ?? undefined,
		},
	};
	return { media, mediaValue };
}

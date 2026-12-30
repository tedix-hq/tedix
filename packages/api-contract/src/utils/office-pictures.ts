import type { OfficePicture } from "./office-file-read";
import {
	attr,
	firstDescendant,
	relationshipId,
	type XmlElement,
	type relationships,
} from "./office-xml";
import type { ZipReader } from "./office-zip";
import {
	OS_IMAGE_MAX_GIF_BYTES,
	OS_IMAGE_MAX_STILL_BYTES,
	OS_OUTPUT_CONTENT_MAX_BYTES,
} from "./os-output-limits";
import { OS_OUTPUT_MAX_IMAGES, rasterImageSize } from "./os-output-assets";

function rasterType(bytes: Uint8Array) {
	if (
		[137, 80, 78, 71, 13, 10, 26, 10].every(
			(byte, index) => bytes[index] === byte,
		)
	)
		return "png";
	if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
	const header = new TextDecoder().decode(bytes.subarray(0, 6));
	if (header === "GIF87a" || header === "GIF89a") return "gif";
	return undefined;
}

export function officePictureReader(zip: ZipReader, reservedBytes = 0) {
	// Leave space for text and structure in the create request. Its normal
	// revision writer moves larger data URLs into the copy's own asset store.
	let remaining = OS_OUTPUT_CONTENT_MAX_BYTES / 2 - reservedBytes;
	let omitted = 0;
	const images = new Map<string, Omit<OfficePicture, "alt"> | null>();

	async function load(target: string) {
		const maxBytes = Math.min(
			OS_IMAGE_MAX_GIF_BYTES,
			Math.floor(((remaining - 32) * 3) / 4),
		);
		const bytes = await zip.bytes(target, maxBytes).catch(() => null);
		if (!bytes) return null;
		const type = rasterType(bytes);
		if (!type || (type !== "gif" && bytes.length > OS_IMAGE_MAX_STILL_BYTES))
			return null;
		const size = rasterImageSize(bytes, type);
		if (!size?.width || !size.height) return null;
		let binary = "";
		for (let offset = 0; offset < bytes.length; offset += 8192)
			binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
		return { ...size, src: `data:image/${type};base64,${btoa(binary)}` };
	}

	return {
		get omitted() {
			return omitted;
		},
		skip(count = 1) {
			omitted += count;
		},
		async read(
			shape: XmlElement,
			rels: ReturnType<typeof relationships>,
			description: XmlElement | undefined,
		): Promise<OfficePicture | null> {
			const blip = firstDescendant(shape, "blip");
			const legacy = firstDescendant(shape, "imagedata");
			const id = blip ? attr(blip, "embed") : legacy && relationshipId(legacy);
			const rel = id ? rels.get(id) : undefined;
			if (rel?.type.endsWith("/image") && remaining > 0) {
				const { target } = rel;
				if (!images.has(target) && images.size < OS_OUTPUT_MAX_IMAGES)
					images.set(target, await load(target));
				const image = images.get(target);
				if (image && image.src.length <= remaining) {
					remaining -= image.src.length;
					const alt =
						description && attr(description, "descr")?.slice(0, 2_000);
					return { ...image, ...(alt ? { alt } : {}) };
				}
			}
			omitted++;
			return null;
		},
	};
}

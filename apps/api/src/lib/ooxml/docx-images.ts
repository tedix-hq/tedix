import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { type DocumentAssets, REL_NS } from "./docx-package-types";
import { xmlEscape } from "./zip";

function imageSize(
	bytes: Uint8Array,
	kind: string,
): { width: number; height: number } | undefined {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (kind === "png" && bytes.length >= 24)
		return { width: view.getUint32(16), height: view.getUint32(20) };
	if (kind === "gif" && bytes.length >= 10)
		return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
	if (kind === "jpeg") {
		let offset = 2;
		while (offset + 8 < bytes.length && bytes[offset] === 0xff) {
			const marker = bytes[offset + 1]!;
			const length = view.getUint16(offset + 2);
			if (
				[
					0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd,
					0xce, 0xcf,
				].includes(marker)
			)
				return {
					height: view.getUint16(offset + 5),
					width: view.getUint16(offset + 7),
				};
			if (length < 2) break;
			offset += 2 + length;
		}
	}
	return undefined;
}

export function imageRunXml(
	node: OsRichTextNode,
	assets: DocumentAssets,
): string {
	const source = node.attrs?.src;
	const match =
		typeof source === "string"
			? /^data:image\/(png|jpeg|gif);base64,([A-Za-z0-9+/=]+)$/.exec(source)
			: null;
	if (!match)
		throw new Error(
			"Word export needs embedded PNG, JPEG or GIF images. Reinsert this image from a file, or export PDF instead.",
		);
	let bytes: Uint8Array;
	try {
		bytes = Uint8Array.from(atob(match[2]!), (c) => c.charCodeAt(0));
	} catch {
		throw new Error("An embedded document image could not be decoded.");
	}
	const index = assets.images.length + 1;
	const name = `media/image${index}.${match[1]}`;
	assets.images.push({ name: `word/${name}`, data: bytes });
	assets.links.push({
		id: `image${index}`,
		type: `${REL_NS}/image`,
		target: name,
	});
	const intrinsic = imageSize(bytes, match[1]!);
	const boundedDimension = (value: unknown) =>
		typeof value === "number" &&
		Number.isFinite(value) &&
		value > 0 &&
		value <= 100000
			? value
			: undefined;
	const width =
		boundedDimension(node.attrs?.width) ?? boundedDimension(intrinsic?.width);
	const height =
		boundedDimension(node.attrs?.height) ??
		(width && intrinsic?.width && intrinsic.height
			? (width * intrinsic.height) / intrinsic.width
			: undefined);
	if (!width || !height || !Number.isFinite(height))
		throw new Error(
			"An image has no readable size. Reinsert it before exporting Word.",
		);
	const scale = Math.min(1, 624 / width, 864 / height);
	const cx = Math.round(width * scale * 9525),
		cy = Math.round(height * scale * 9525);
	const alt = xmlEscape(
		typeof node.attrs?.alt === "string" ? node.attrs.alt : "Document image",
	);
	return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${index}" name="Image ${index}" descr="${alt}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="Image ${index}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="image${index}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

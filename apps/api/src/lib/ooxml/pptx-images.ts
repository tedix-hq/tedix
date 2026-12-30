import type {
	OsPresentationCanvasSlide,
	OsPresentationElement,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { decodeOsExportImage, fetchOsExportImage } from "../os-export-images";
import { unsafeSvgReason } from "../../services/os-workspace-icon";
import { xmlEscape } from "./zip";
import {
	pptxImageFrame,
	presentationImageDimensions,
} from "./presentation-image";

export interface PptxImage {
	name: string;
	data: Uint8Array;
	width: number;
	height: number;
	svg?: Uint8Array;
}

function imageDimensions(bytes: Uint8Array, png: boolean) {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (png && bytes.length >= 24)
		return { width: view.getUint32(16), height: view.getUint32(20) };
	let offset = 2;
	while (!png && offset + 8 < bytes.length && bytes[offset] === 255) {
		const marker = bytes[offset + 1]!;
		const length = view.getUint16(offset + 2);
		if (
			[
				192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207,
			].includes(marker)
		)
			return {
				height: view.getUint16(offset + 5),
				width: view.getUint16(offset + 7),
			};
		if (length < 2) break;
		offset += length + 2;
	}
	throw new Error("PPTX image has no readable dimensions");
}

export type PptxSvgRasterizer = (
	source: string,
	width: number,
	height: number,
) => Promise<Uint8Array>;

const transparentPng = Uint8Array.from(
	atob(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=",
	),
	(character) => character.charCodeAt(0),
);

export async function collectPptxImages(
	slides: OsPresentationCanvasSlide[],
	rasterizeSvg?: PptxSvgRasterizer,
): Promise<Map<string, PptxImage>> {
	const images = new Map<string, PptxImage>();
	for (const slide of slides) {
		for (const element of slide.elements) {
			if (
				(element.type !== "image" && element.type !== "svg") ||
				!element.src ||
				images.has(element.src)
			)
				continue;
			const source = element.src.startsWith("data:")
				? element.src
				: await fetchOsExportImage(element.src);
			if (/^data:image\/svg\+xml[;,]/i.test(source)) {
				const { bytes } = decodeOsExportImage(source);
				const markup = new TextDecoder().decode(bytes);
				const unsafe = unsafeSvgReason(markup);
				if (unsafe) throw new Error(unsafe);
				const svg = markup.replace(
					/<svg\b([^>]*?)(\/?)>/,
					(root, attributes: string, close: string) =>
						/\sxmlns\s*=/.test(attributes)
							? root
							: `<svg xmlns="http://www.w3.org/2000/svg"${attributes}${close}>`,
				);
				const vector = new TextEncoder().encode(svg);
				const embedded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
				const dimensions = presentationImageDimensions(
					`data:image/svg+xml;base64,${bytes.toString("base64")}`,
				);
				if (!dimensions) throw new Error("Invalid PPTX image dimensions");
				const { width, height } = dimensions;
				const scale = Math.min(1, 1600 / Math.max(width, height));
				const data = rasterizeSvg
					? await rasterizeSvg(
							embedded,
							Math.max(1, Math.ceil(width * scale)),
							Math.max(1, Math.ceil(height * scale)),
						)
					: transparentPng;
				images.set(element.src, {
					name: `image${images.size + 1}.png`,
					data,
					svg: vector,
					width,
					height,
				});
				continue;
			}
			const match =
				/^data:image\/(png|jpeg|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(source);
			if (!match)
				throw new Error(
					"PPTX images must be PNG, JPEG, GIF or self-contained SVG",
				);
			if (match[2]!.length > 14 * 1024 * 1024)
				throw new Error("PPTX image exceeds 10 MB");
			const data = Uint8Array.from(atob(match[2]!), (character) =>
				character.charCodeAt(0),
			);
			const png = match[1]!.toLowerCase() === "png";
			if (
				png
					? ![137, 80, 78, 71, 13, 10, 26, 10].every(
							(byte, index) => data[index] === byte,
						)
					: match[1]!.toLowerCase() === "jpeg" &&
						!(data[0] === 255 && data[1] === 216 && data[2] === 255)
			)
				throw new Error("Invalid PPTX image bytes");
			if (data.byteLength > 10 * 1024 * 1024)
				throw new Error("PPTX image exceeds 10 MB");
			const dimensions =
				png || match[1]!.toLowerCase() === "jpeg"
					? imageDimensions(data, png)
					: presentationImageDimensions(source);
			if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0)
				throw new Error("Invalid PPTX image dimensions");
			images.set(element.src, {
				name: `image${images.size + 1}.${match[1]!.toLowerCase()}`,
				data,
				...dimensions,
			});
		}
	}
	return images;
}

export function pptxPicture(
	element: OsPresentationElement,
	id: number,
	relationshipId: string,
	image: PptxImage,
	hyperlink = "",
): string {
	const frame = pptxImageFrame(element, image);
	const { x, y, width, height } = frame.element;
	const rotation = element.style.rotation
		? ` rot="${Math.round(element.style.rotation * 60000)}"`
		: "";
	const blip = image.svg
		? `<a:blip r:embed="${relationshipId}"><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="${relationshipId}Svg"/></a:ext></a:extLst></a:blip>`
		: `<a:blip r:embed="${relationshipId}"/>`;
	return `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${xmlEscape(element.id)}" descr="${xmlEscape(element.text ?? "")}">${hyperlink}</p:cNvPr><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill>${blip}${frame.crop}<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm${rotation}><a:off x="${Math.round(x * 10160)}" y="${Math.round(y * 10160)}"/><a:ext cx="${Math.max(1, Math.round(width * 10160))}" cy="${Math.max(1, Math.round(height * 10160))}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
}

import { Buffer } from "node:buffer";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { slideFocalPosition } from "@tedix/api-contract/utils/presentation-style";
import {
	runBrowserQuickAction,
	isUsableScreenshot,
} from "../integrations/browser-run/client";
import {
	inlineOsExportImages,
	type OsExportAssetReader,
} from "./os-export-images";
import { escapeHtml } from "@tedix/chat-transport/escape-html";
import { OS_EXPORT_RESOURCE_WAIT } from "./os-export-browser-resources";

export async function rasterizeOsPptxImage(
	browser: unknown,
	source: string,
	width: number,
	height: number,
	fit: "contain" | "cover" = "contain",
	objectPosition?: string,
	zoom?: number,
): Promise<Uint8Array> {
	const response = await runBrowserQuickAction(browser, "screenshot", {
		html: `<!doctype html><html><head><style>html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent}img{display:block;width:100%;height:100%;object-fit:${fit}${objectPosition ? `;object-position:${escapeHtml(objectPosition)}` : ""}${zoom ? `;transform:scale(${Number(zoom)});transform-origin:${escapeHtml(objectPosition ?? "50% 50%")}` : ""}}</style></head><body><img alt="" src="${escapeHtml(source)}"></body></html>`,
		viewport: { width, height, deviceScaleFactor: 1 },
		screenshotOptions: { type: "png", omitBackground: true, fullPage: false },
		...OS_EXPORT_RESOURCE_WAIT,
	});
	const bytes = new Uint8Array(await response.arrayBuffer());
	const type = response.headers.get("content-type") ?? "";
	if (!type.startsWith("image/png") || !isUsableScreenshot(bytes, type))
		throw new Error("PPTX image conversion returned an invalid PNG");
	return bytes;
}

/** Keep CDN-negotiated WebP images readable by the native Office writer. */
export async function prepareOsPptxImages(
	content: OsOutputContent,
	browser: unknown,
	readAsset?: OsExportAssetReader,
): Promise<OsOutputContent> {
	const copy = await inlineOsExportImages(content, readAsset);
	if (copy.kind !== "presentation") return copy;
	const converted = new Map<string, string>();
	const png = async (
		source: string,
		width: number,
		height: number,
		fit: "contain" | "cover",
		objectPosition?: string,
		zoom?: number,
	) => {
		if (!/^data:image\/webp;/i.test(source)) return source;
		width = Math.ceil(width);
		height = Math.ceil(height);
		const key = `${width}:${height}:${fit}:${objectPosition ?? ""}:${zoom ?? ""}:${source}`;
		const cached = converted.get(key);
		if (cached) return cached;
		const bytes = await rasterizeOsPptxImage(
			browser,
			source,
			width,
			height,
			fit,
			objectPosition,
			zoom,
		);
		const result = `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
		converted.set(key, result);
		return result;
	};
	if (copy.deck?.logo)
		copy.deck.logo.src = await png(copy.deck.logo.src, 240, 36, "contain");
	for (const slide of copy.deck?.slides ?? []) {
		if (slide.backgroundImage)
			slide.backgroundImage = await png(
				slide.backgroundImage,
				1200,
				675,
				"cover",
			);
		for (const element of slide.elements) {
			if (
				(element.type === "image" || element.type === "logo") &&
				element.src
			) {
				const source = element.src;
				const zoom = element.props?.cropZoom;
				element.src = await png(
					element.src,
					element.width,
					element.height,
					zoom ? "cover" : (element.style.fit ?? "contain"),
					slideFocalPosition(element),
					zoom,
				);
				if (element.src !== source && zoom) {
					delete element.props?.cropZoom;
					delete element.props?.focalPoint;
					element.style.fit = "cover";
				}
			}
		}
	}
	return copy;
}

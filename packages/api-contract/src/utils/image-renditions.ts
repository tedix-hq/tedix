/**
 * Shared picture-rendition policy: the small preset set every surface
 * (workspace files, chat attachments, skill-run media, hosted Images
 * avatars/logos) selects from, so unique Cloudflare transformations stay
 * bounded against the monthly allowance.
 */

export const IMAGE_RENDITION_WIDTHS = [96, 320, 640, 1280] as const;
export type ImageRenditionWidth = (typeof IMAGE_RENDITION_WIDTHS)[number];

export const IMAGE_RENDITION_FORMATS = {
	webp: "image/webp",
	avif: "image/avif",
	jpeg: "image/jpeg",
	png: "image/png",
} as const;
export type ImageRenditionFormat = keyof typeof IMAGE_RENDITION_FORMATS;

/**
 * Raster types the Images binding can transform. SVG stays vector (it is also
 * excluded from inline rendering elsewhere); ICO and font icons keep the
 * original bytes.
 */
export function isRenditionableRaster(mimeType: string): boolean {
	const mime = mimeType.split(";")[0]!.trim().toLowerCase();
	return (
		mime === "image/png" ||
		mime === "image/jpeg" ||
		mime === "image/webp" ||
		mime === "image/gif" ||
		mime === "image/avif"
	);
}

export function parseImageRenditionWidth(
	raw: string | null,
): ImageRenditionWidth | null {
	if (!raw) return null;
	const width = Number(raw);
	return (IMAGE_RENDITION_WIDTHS as readonly number[]).includes(width)
		? (width as ImageRenditionWidth)
		: null;
}

export function parseImageRenditionFormat(
	raw: string | null,
): (typeof IMAGE_RENDITION_FORMATS)[ImageRenditionFormat] | null {
	if (!raw) return null;
	return raw in IMAGE_RENDITION_FORMATS
		? IMAGE_RENDITION_FORMATS[raw as ImageRenditionFormat]
		: null;
}

export type ImageRenditionRequest = {
	width: ImageRenditionWidth;
	format: (typeof IMAGE_RENDITION_FORMATS)[ImageRenditionFormat];
};

/**
 * Read `w`/`f` from a media URL's query. Only preset values are honoured —
 * arbitrary widths would grow the unique-transformation meter without bound.
 * A non-preset request returns null so callers fall through to the original.
 */
export function parseImageRenditionRequest(
	url: string | URL,
): ImageRenditionRequest | null {
	const params =
		typeof url === "string" ? new URL(url).searchParams : url.searchParams;
	const width = parseImageRenditionWidth(params.get("w"));
	if (!width) return null;
	return {
		width,
		format: parseImageRenditionFormat(params.get("f")) ?? "image/webp",
	};
}

/**
 * Append `w`/`f` to an existing media URL, preserving its signature params.
 * Local blob/data URLs are already in memory — they pass through untouched.
 */
export function imageRenditionUrl(
	src: string,
	width: ImageRenditionWidth,
	format?: ImageRenditionFormat,
): string {
	if (/^(?:blob:|data:)/i.test(src)) return src;
	const url = new URL(src, "https://renditions.invalid");
	url.searchParams.set("w", String(width));
	if (format) url.searchParams.set("f", format);
	return src.startsWith("http")
		? url.toString()
		: url.pathname + url.search + url.hash;
}

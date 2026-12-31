/**
 * Images of a file are stored apart from its content. The content names each
 * one by the SHA-256 of its bytes: `tedix-asset:<sha256>`. This module has no
 * schema imports so an editor bundle can use it.
 */

export const OS_OUTPUT_ASSET_SCHEME = "tedix-asset:";

/** The largest image one file may store, in bytes. */
export const OS_OUTPUT_ASSET_MAX_BYTES = 5 * 1024 * 1024;

/** Maximum distinct images in one file's asset store. */
export const OS_OUTPUT_MAX_IMAGES = 100;

export function isDocumentImageNode(type: string): boolean {
	return type === "image" || type === "inlineImage";
}

export function rasterImageSize(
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
				marker >= 0xc0 &&
				marker <= 0xcf &&
				![0xc4, 0xc8, 0xcc].includes(marker)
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

/**
 * The longest embedded `data:` image a writer may send: the largest stored
 * image as base64 text, with room for the `data:` prefix. A save moves it out
 * of the content, so this bounds one request, not a stored file.
 */
export const OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS = 7_100_000;

/**
 * The longest `data:` image a stored file keeps in its content. Longer ones
 * are stored as assets; a tiny inline icon stays where it is.
 */
export const OS_OUTPUT_INLINE_IMAGE_MAX_CHARS = 2_048;

export function outputAssetReference(sha256: string): string {
	return `${OS_OUTPUT_ASSET_SCHEME}${sha256}`;
}

export function outputAssetPrefix(scope: {
	organizationId: string;
	outputId: string;
}) {
	for (const part of [scope.organizationId, scope.outputId])
		if (!part || /[/\\\u0000-\u001f]/.test(part))
			throw new Error("Invalid output asset scope");
	return `os-output-assets/v1/${scope.organizationId}/${scope.outputId}/`;
}

export function outputAssetKey(
	scope: Parameters<typeof outputAssetPrefix>[0],
	sha256: string,
) {
	if (!/^[a-f0-9]{64}$/.test(sha256))
		throw new Error("Invalid output asset digest");
	return `${outputAssetPrefix(scope)}${sha256}`;
}

/** The digest a reference names, or null when the string is not a reference. */
export function outputAssetDigest(
	source: string | null | undefined,
): string | null {
	const match = source && /^tedix-asset:([a-f0-9]{64})$/.exec(source);
	return match ? match[1]! : null;
}

/** Whether the source is an embedded image too large to stay in stored content. */
export function isLargeEmbeddedImage(source: string): boolean {
	return (
		source.length > OS_OUTPUT_INLINE_IMAGE_MAX_CHARS && /^data:/i.test(source)
	);
}

type RichNode = {
	type: string;
	attrs?: Record<string, unknown>;
	content?: RichNode[];
};
type ImageContent = {
	kind: string;
	workbook?: { sheets: { pictures?: { src: string }[] }[] };
	deck?: {
		logo?: { src: string };
		slides: Array<{
			backgroundImage?: string;
			elements: Array<{ type: string; src?: string }>;
		}>;
	};
	slides?: Array<{
		canvas?: {
			backgroundImage?: string;
			elements?: Array<{ type: string; src?: string }>;
		};
	}>;
	appearance?: { look?: { logo?: { src: string } } };
	richText?: { content?: RichNode[] };
	suggested?: { content?: RichNode[] } | null;
};

/**
 * Visit every image source a file carries: sheet pictures, slide element
 * `src` (images, SVGs and logos), slide `backgroundImage`, the logo of a deck
 * or a document's look and document image `attrs.src`. A string returned by `visit` replaces the source
 * in place.
 */
export function visitOutputImageSources(
	content: unknown,
	visit: (source: string) => string | void,
): void {
	const body = content as ImageContent;
	const slide = (canvas: {
		backgroundImage?: string;
		elements?: Array<{ type: string; src?: string }>;
	}) => {
		if (canvas.backgroundImage)
			canvas.backgroundImage =
				visit(canvas.backgroundImage) ?? canvas.backgroundImage;
		for (const element of canvas.elements ?? [])
			if (
				(element.type === "image" ||
					element.type === "svg" ||
					element.type === "logo") &&
				element.src
			)
				element.src = visit(element.src) ?? element.src;
	};
	if (body?.kind === "sheet") {
		for (const sheet of body.workbook?.sheets ?? [])
			for (const picture of sheet.pictures ?? [])
				picture.src = visit(picture.src) ?? picture.src;
	} else if (body?.kind === "presentation") {
		if (body.deck?.logo?.src)
			body.deck.logo.src = visit(body.deck.logo.src) ?? body.deck.logo.src;
		for (const entry of body.deck?.slides ?? []) slide(entry);
		for (const entry of body.slides ?? [])
			if (entry.canvas) slide(entry.canvas);
	} else if (body?.kind === "document") {
		const logo = body.appearance?.look?.logo;
		if (logo?.src) logo.src = visit(logo.src) ?? logo.src;
		const node = (entry: RichNode) => {
			if (
				isDocumentImageNode(entry.type) &&
				typeof entry.attrs?.src === "string"
			)
				entry.attrs.src = visit(entry.attrs.src) ?? entry.attrs.src;
			for (const child of entry.content ?? []) node(child);
		};
		for (const text of [body.richText, body.suggested])
			for (const entry of text?.content ?? []) node(entry);
	}
}

/** The distinct image sources of a file's content that satisfy `keep`. */
export function listOutputImageSources(
	content: unknown,
	keep: (source: string) => boolean = () => true,
): string[] {
	const found = new Set<string>();
	visitOutputImageSources(content, (source) => {
		if (keep(source)) found.add(source);
	});
	return [...found];
}

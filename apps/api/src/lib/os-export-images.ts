import { Buffer } from "node:buffer";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import {
	isDocumentImageNode,
	listOutputImageSources,
	outputAssetDigest,
	visitOutputImageSources,
} from "@tedix/api-contract/utils/os-output-assets";
import { guardedFetch, validateUrl } from "@tedix/ssrf-guard";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"image/svg+xml",
]);

/** Inline image bytes so Browser Rendering never visits caller-chosen origins. */
export async function fetchOsExportImage(
	source: string,
	maxBytes = MAX_IMAGE_BYTES,
): Promise<string> {
	const megabytes = formatMegabytes(maxBytes);
	const response = await guardedFetch(
		source,
		{
			signal: AbortSignal.timeout(10_000),
			headers: { Accept: [...IMAGE_TYPES].join(", ") },
		},
		{
			// The public website serves authored images; other Tedix service hosts
			// remain blocked. Apply this narrower exception at every redirect hop.
			allowTedixHosts: true,
			fetchFn: (url, init) => {
				const target = new URL(url);
				const error = validateUrl(url, {
					allowTedixHosts: target.hostname === "tedix.dev",
				});
				if (error || target.username || target.password)
					throw new Error(error ?? "Image URL credentials are forbidden");
				return fetch(url, init);
			},
		},
	);
	const type = response.headers
		.get("content-type")
		?.split(";")[0]
		?.trim()
		.toLowerCase();
	if (
		!response.ok ||
		!type ||
		!IMAGE_TYPES.has(type) ||
		Number(response.headers.get("content-length")) > maxBytes
	) {
		await response.body?.cancel();
		throw new Error(
			`Export image must be a public HTTPS raster image of at most ${megabytes}`,
		);
	}
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Export image has no body");
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) throw new Error(`Export image exceeds ${megabytes}`);
			chunks.push(value);
		}
	} finally {
		await reader.cancel();
	}
	const bytes = Buffer.concat(chunks);
	validateExportImage(bytes, type, maxBytes);
	return `data:${type};base64,${bytes.toString("base64")}`;
}

function formatMegabytes(bytes: number): string {
	return `${bytes / (1024 * 1024)} MB`;
}

/**
 * Whether the text is an SVG root element after an optional XML declaration
 * and comments. Each comment ends at its first `-->`, so nothing is read twice.
 */
function startsWithSvg(text: string): boolean {
	const declaration = /\s*(?:<\?xml[^>]*>\s*)?/iy;
	declaration.exec(text);
	let at = declaration.lastIndex;
	while (text.startsWith("<!--", at)) {
		const end = text.indexOf("-->", at + 4);
		if (end === -1) return false;
		const space = /\s*/y;
		space.lastIndex = end + 3;
		space.exec(text);
		at = space.lastIndex;
	}
	return /^<svg\b/i.test(text.slice(at, at + 5));
}

function validateExportImage(
	bytes: Buffer,
	type: string,
	maxBytes = MAX_IMAGE_BYTES,
): void {
	if (bytes.length === 0) throw new Error("Export image is empty");
	if (bytes.length > maxBytes)
		throw new Error(`Export image exceeds ${formatMegabytes(maxBytes)}`);
	if (type === "image/svg+xml") {
		// Inspect XML character references too: they can hide CSS tokens or escapes.
		// This is an inspection copy; successful exports preserve the original bytes.
		const svg = bytes
			.toString("utf8")
			.replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (entity, code: string) => {
				const value = /^x/i.test(code)
					? Number.parseInt(code.slice(1), 16)
					: Number.parseInt(code, 10);
				return value <= 0x10ffff ? String.fromCodePoint(value) : entity;
			})
			.replace(/&quot;/g, '"')
			.replace(/&apos;/g, "'");
		if (
			!startsWithSvg(svg) ||
			// CSS escapes are outside the export subset, even for local references.
			svg.includes("\\") ||
			/<!DOCTYPE|<!ENTITY|<(?:script|foreignObject|iframe|object|embed)\b|\son\w+\s*=|javascript:|@import/i.test(
				svg,
			) ||
			Array.from(svg.matchAll(/\b(?:href|src)\s*=\s*["']([^"']*)/gi)).some(
				(match) => !match[1]!.startsWith("#"),
			) ||
			// CSS closes an unfinished url( at the end, so it counts as one too.
			Array.from(svg.matchAll(/url\(([^)]*)/gi)).some(
				(match) =>
					!match[1]!
						.trim()
						.replace(/^["']|["']$/g, "")
						.startsWith("#"),
			)
		) {
			throw new Error(
				"Export SVG must be a self-contained image without active content",
			);
		}
	}
}

/** The type and bytes of an embedded image, after the export image checks. */
export function decodeOsExportImage(source: string): {
	type: string;
	bytes: Buffer;
} {
	const match = /^data:([^;,]+)((?:;[^,]*)?),([\s\S]*)$/i.exec(source);
	const type = match?.[1]?.toLowerCase();
	if (!match || !type || !IMAGE_TYPES.has(type))
		throw new Error("Invalid export image data URL");
	// Percent decoding must preserve binary octets as well as UTF-8 SVG text.
	const payload = Buffer.from(match[3]!, "utf8")
		.toString("latin1")
		.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
	const bytes = Buffer.from(
		/;base64$/i.test(match[2]!) ? atob(payload) : payload,
		"latin1",
	);
	validateExportImage(bytes, type);
	return { type, bytes };
}

/** Reads one stored image of the file being exported, as a data URL. */
export type OsExportAssetReader = (reference: string) => Promise<string>;

/**
 * Replace only the file's stored image references with embedded copies. Web
 * links stay links: use this where a renderer wants them untouched.
 */
export async function inlineOsOutputAssets<T extends OsOutputContent>(
	content: T,
	readAsset: OsExportAssetReader,
): Promise<T> {
	const references = listOutputImageSources(
		content,
		(source) => outputAssetDigest(source) !== null,
	);
	if (references.length === 0) return content;
	const embedded = new Map<string, string>();
	for (const reference of references)
		embedded.set(reference, await readAsset(reference));
	const copy = structuredClone(content);
	visitOutputImageSources(copy, (source) => embedded.get(source));
	return copy;
}

export async function inlineOsExportImages<T extends OsOutputContent>(
	content: T,
	readAsset?: OsExportAssetReader,
): Promise<T> {
	const copy = structuredClone(content);
	const sources = new Map<string, string>();
	const inline = async (source: string) => {
		let result = sources.get(source);
		if (!result) {
			if (/^data:/i.test(source)) {
				decodeOsExportImage(source);
				result = source;
			} else if (outputAssetDigest(source)) {
				if (!readAsset)
					throw new Error("Export cannot read this file's stored images");
				result = await readAsset(source);
			} else {
				result = await fetchOsExportImage(source);
			}
			sources.set(source, result);
		}
		return result;
	};
	if (copy.kind === "sheet") {
		for (const sheet of copy.workbook?.sheets ?? [])
			for (const picture of sheet.pictures ?? [])
				picture.src = await inline(picture.src);
	} else if (copy.kind === "presentation") {
		if (copy.deck?.logo) copy.deck.logo.src = await inline(copy.deck.logo.src);
		for (const slide of copy.deck?.slides ?? []) {
			if (slide.backgroundImage)
				slide.backgroundImage = await inline(slide.backgroundImage);
			for (const element of slide.elements) {
				if (
					(element.type === "image" ||
						element.type === "svg" ||
						element.type === "logo") &&
					element.src
				) {
					element.src = await inline(element.src);
				}
			}
		}
	} else if (copy.kind === "document") {
		const logo = copy.appearance?.look?.logo;
		if (logo) logo.src = await inline(logo.src);
		const visit = async (node: OsRichTextNode) => {
			if (
				isDocumentImageNode(node.type) &&
				typeof node.attrs?.src === "string"
			) {
				node.attrs.src = await inline(node.attrs.src);
			}
			for (const child of node.content ?? []) await visit(child);
		};
		for (const node of copy.richText?.content ?? []) await visit(node);
	}
	return copy;
}

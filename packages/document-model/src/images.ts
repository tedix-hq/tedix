import { Image } from "@tiptap/extension-image";

/**
 * Embedded copies of the images the frame may not load itself, by source: a
 * web link or an image stored with the file (`tedix-asset:` reference). ""
 * while loading or after a failure.
 */
const embedded = new Map<string, string>();
/** What is needed of the page the images are drawn on. */
export interface ImagePage {
	querySelectorAll(tag: "img"): Iterable<{
		dataset: Record<string, string | undefined>;
		src: string;
	}>;
}
let linkedRoot: ImagePage | undefined,
	readLinked: ((url: string) => Promise<string>) | undefined;

function requestLinked(link: string) {
	embedded.set(link, "");
	void readLinked?.(link).then(
		(source) => {
			embedded.set(link, source);
			for (const image of linkedRoot?.querySelectorAll("img") ?? [])
				if (image.dataset.linkedImage === link) image.src = source;
		},
		() => undefined,
	);
}
/** Ask again for linked images that could not be read. */
export function retryLinkedImages() {
	for (const [link, source] of embedded) if (!source) requestLinked(link);
}

export function createLinkedImage(
	element?: ImagePage,
	readImage?: (url: string) => Promise<string>,
	inline = false,
) {
	if (element) {
		linkedRoot = element;
		readLinked = readImage;
	}
	return Image.extend({
		name: inline ? "inlineImage" : "image",
		addCommands() {
			return inline ? {} : (this.parent?.() ?? {});
		},
		parseHTML() {
			return [
				{
					tag: inline
						? "img[data-doc-inline-image]"
						: "img[src]:not([data-doc-inline-image])",
				},
			];
		},
		addAttributes() {
			return {
				...this.parent?.(),
				// The document keeps the link or reference; only what is drawn changes.
				src: {
					default: null,
					parseHTML: (element: { getAttribute(name: string): string | null }) =>
						element.getAttribute("data-linked-image") ??
						element.getAttribute("src"),
					// The frame may not load web or stored images: draw the
					// embedded copy, or one transparent pixel until it arrives.
					renderHTML: ({ src }: { src?: unknown }) => {
						if (typeof src !== "string" || !/^(https|tedix-asset):/i.test(src))
							return { src };
						if (!embedded.has(src)) requestLinked(src);
						return {
							src:
								embedded.get(src) ||
								"data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==",
							"data-linked-image": src,
						};
					},
				},
			};
		},
	}).configure({
		allowBase64: true,
		inline,
		HTMLAttributes: inline ? { "data-doc-inline-image": "" } : {},
		resize: inline
			? false
			: {
					enabled: true,
					directions: ["bottom-right"],
					minWidth: 80,
					minHeight: 40,
					alwaysPreserveAspectRatio: true,
				},
	});
}

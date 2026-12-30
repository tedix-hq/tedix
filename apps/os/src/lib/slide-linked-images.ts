import type {
	OsPresentationCanvasSlide,
	OsPresentationElement,
	OsPresentationLogo,
	OsPresentationTheme,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import {
	slideBackgroundMarkup,
	slideElementMarkup,
	type PresentationAppearance,
} from "@tedix/api-contract/utils/presentation-style";

/** One transparent pixel: what an image shows until its embedded copy arrives. */
const BLANK =
	"data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

/** A source the frame cannot draw itself: a web link or an image stored with the file. */
const isLink = (source: string | null | undefined): source is string =>
	!!source &&
	(/^https:\/\//i.test(source) || outputAssetDigest(source) !== null);

/**
 * Puts slide markup on screen where the browser may not load images itself.
 * A web link or an image stored with the file (`tedix-asset:` reference) is
 * drawn from an embedded copy that `read` fetches once per source; until it
 * arrives the image is blank, and if it cannot be read the image is marked
 * `data-linked-state="failed"`. Only the markup changes: the slide, element
 * and appearance passed in keep their links and references.
 */
export function createSlideLinkedImages(
	root: ParentNode,
	read: (url: string) => Promise<string>,
) {
	const embedded = new Map<string, string>();
	const waiting = new Map<string, "loading" | "failed">();
	const shown = (link: string) => embedded.get(link) ?? BLANK;
	const images = (link: string) =>
		[
			...root.querySelectorAll<HTMLImageElement>("img[data-linked-image]"),
		].filter((image) => image.dataset.linkedImage === link);

	function request(link: string) {
		if (embedded.has(link) || waiting.get(link) === "loading") return;
		waiting.set(link, "loading");
		for (const image of images(link)) image.dataset.linkedState = "loading";
		void read(link)
			.then((source) => {
				if (!/^data:image\//i.test(source)) throw new Error("Not an image");
				embedded.set(link, source);
				waiting.delete(link);
				for (const image of images(link)) {
					image.src = source;
					delete image.dataset.linkedState;
				}
			})
			.catch(() => {
				waiting.set(link, "failed");
				for (const image of images(link)) image.dataset.linkedState = "failed";
			});
	}
	function track(
		node: HTMLElement,
		link: string | null | undefined,
		selector = ":scope > img",
	) {
		const image = node.querySelector<HTMLImageElement>(selector);
		if (!image || !isLink(link)) return;
		image.dataset.linkedImage = link;
		if (embedded.has(link)) return;
		// A link that failed stays failed until `retry`.
		if (!waiting.has(link)) request(link);
		image.dataset.linkedState = waiting.get(link) ?? "loading";
	}

	return {
		/** Draw one element's content into its node. */
		element(
			node: HTMLElement,
			element: OsPresentationElement,
			appearance?: PresentationAppearance,
			links = false,
		) {
			const logo = appearance?.logoUrl;
			node.innerHTML = slideElementMarkup(
				isLink(element.src) ? { ...element, src: shown(element.src) } : element,
				"canvas",
				isLink(logo) ? { ...appearance, logoUrl: shown(logo) } : appearance,
				links,
			);
			track(
				node,
				element.type === "logo"
					? (element.src ?? logo)
					: element.type === "image" || element.type === "svg"
						? element.src
						: undefined,
				element.props?.cropZoom ? "[data-picture-crop] > img" : undefined,
			);
		},
		/** Draw a slide's background layers into their node. */
		background(
			node: HTMLElement,
			slide: OsPresentationCanvasSlide,
			appearance?: PresentationAppearance,
			logo?: OsPresentationLogo,
			brand?: { theme?: OsPresentationTheme; index: number },
		) {
			const link = slide.backgroundImage;
			node.innerHTML = slideBackgroundMarkup(
				isLink(link) ? { ...slide, backgroundImage: shown(link) } : slide,
				"canvas",
				appearance,
				logo && isLink(logo.src) ? { ...logo, src: shown(logo.src) } : logo,
				brand,
			);
			track(node, link, ":scope > img:not([data-slide-logo])");
			track(node, logo?.src, ":scope > img[data-slide-logo]");
		},
		/** The embedded copy of a source, once it has been read. */
		copy: (source: string | null | undefined) =>
			source ? embedded.get(source) : undefined,
		/** Ask again for the failed links still on screen. */
		retry() {
			for (const [link, state] of waiting) {
				if (state !== "failed") continue;
				waiting.delete(link);
				if (images(link).length) request(link);
			}
		},
	};
}

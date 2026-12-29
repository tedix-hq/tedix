import {
	OsPresentationCanvasSlideSchema,
	presentationSlideTextLength,
	type OsPresentationCanvasSlide,
} from "@tedix/api-contract/schemas/os-output-presentation";
import {
	OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS,
	OS_OUTPUT_MAX_IMAGES,
	outputAssetDigest,
	visitOutputImageSources,
} from "@tedix/api-contract/utils/os-output-assets";
import {
	OS_DECK_MAX_SLIDES,
	OS_SLIDE_MAX_TEXT_CHARS,
} from "@tedix/api-contract/utils/os-output-limits";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { dropSlideSheetLink } from "@tedix/api-contract/utils/slide-sheet-values";
import * as z from "zod";
import type { SlidesContext } from "./slides-context";
import { duplicateCanvasSlide } from "./slides-engine";

const PREFIX = "Tedix Slides v1\n";
const MAX_CLIPBOARD_CHARS = 32 * 1024 * 1024;
const IMAGE_PREFIX = "clipboard-image:";
const embeddedImage = /^data:image\//i;
const ClipboardSlides = z.object({
	slides: z
		.array(OsPresentationCanvasSlideSchema)
		.min(1)
		.max(OS_DECK_MAX_SLIDES),
	images: z
		.array(
			z.string().max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS).regex(embeddedImage),
		)
		.max(OS_OUTPUT_MAX_IMAGES),
});

function encodeSlides(slides: OsPresentationCanvasSlide[], images: string[]) {
	const text = PREFIX + JSON.stringify({ slides, images });
	if (text.length > MAX_CLIPBOARD_CHARS)
		throw new Error("Copy fewer slides at a time.");
	return text;
}

function freezeChart(slide: OsPresentationCanvasSlide) {
	for (const element of slide.elements) {
		dropSlideSheetLink(element);
		if (!element.props?.sheetChart) continue;
		const { sheetChart: _source, ...props } = element.props;
		element.props = { ...props, sheetChartSnapshot: true };
	}
}

export function createSlidesClipboard(
	ctx: SlidesContext,
	selectedSlides: () => OsPresentationCanvasSlide[],
	placeSlides: (slides: OsPresentationCanvasSlide[], after?: string) => void,
	storeImage: (source: string) => Promise<string>,
) {
	const { root, state, nav, bridge, slot } = ctx;
	let copying = false;
	let pasting = false;
	const ready = () =>
		state.available &&
		!state.loading &&
		!state.destroyed &&
		ctx.presenter.hidden;

	async function bundle(
		slides: OsPresentationCanvasSlide[],
		sources: string[],
	) {
		const images: string[] = [];
		let size = 0;
		for (const url of sources) {
			const dataUrl = embeddedImage.test(url)
				? url
				: (
						await bridge.call<{ dataUrl: string }>("outputs.image", {
							slot,
							url,
						})
					).dataUrl;
			if (!embeddedImage.test(dataUrl))
				throw new Error("A picture could not be copied.");
			size += dataUrl.length;
			if (size > MAX_CLIPBOARD_CHARS)
				throw new Error("Copy fewer slides at a time.");
			images.push(dataUrl);
		}
		return encodeSlides(slides, images);
	}

	async function copy(event?: ClipboardEvent) {
		if (copying || !ready()) return;
		ctx.commitText();
		const slides = structuredClone(selectedSlides());
		if (!slides.length) return;
		event?.preventDefault();
		copying = true;
		try {
			const indexes = new Map<string, string>();
			for (const slide of slides) {
				freezeChart(slide);
				for (const element of slide.elements)
					if (
						element.type === "logo" &&
						!element.src &&
						ctx.context.appearance?.logoUrl
					)
						element.src = ctx.context.appearance.logoUrl;
			}
			visitOutputImageSources(
				{ kind: "presentation", deck: { slides } },
				(source) => {
					if (
						!embeddedImage.test(source) &&
						!/^https:\/\//i.test(source) &&
						!outputAssetDigest(source)
					)
						throw new Error("A picture has a source that cannot be copied.");
					if (!indexes.has(source))
						indexes.set(source, `${IMAGE_PREFIX}${indexes.size}`);
					return indexes.get(source);
				},
			);
			const sources = [...indexes.keys()];
			if (sources.length > OS_OUTPUT_MAX_IMAGES)
				throw new Error("Copy fewer slides at a time.");
			const clipboard = navigator.clipboard;
			if (
				event?.clipboardData &&
				sources.every((url) => embeddedImage.test(url))
			) {
				// Native copy can finish in the event when there are no host reads.
				event.clipboardData.setData(
					"text/plain",
					encodeSlides(slides, sources),
				);
			} else if (typeof ClipboardItem !== "undefined" && clipboard?.write) {
				// Start the write during the gesture; Safari requires this even if
				// the bytes come back from the host later.
				const data = bundle(slides, sources).then(
					(text) => new Blob([text], { type: "text/plain" }),
				);
				await Promise.all([
					clipboard.write([new ClipboardItem({ "text/plain": data })]),
					data,
				]);
			} else if (clipboard?.writeText) {
				await clipboard.writeText(await bundle(slides, sources));
			} else
				throw new Error("Clipboard access is unavailable in this browser.");
			if (!state.destroyed)
				ctx.message(
					`${slides.length} ${slides.length === 1 ? "slide" : "slides"} copied. Open a deck and paste.`,
					false,
					4000,
				);
		} catch (error) {
			if (!state.destroyed)
				ctx.message(
					`Slides could not be copied. ${errorMessage(error)}`,
					true,
					6000,
				);
		} finally {
			copying = false;
		}
	}

	async function paste(text: string) {
		if (pasting || !ready() || !ctx.editable) return;
		pasting = true;
		try {
			if (text.length > MAX_CLIPBOARD_CHARS)
				throw new Error("The clipboard contains too many slides or pictures.");
			const value = ClipboardSlides.safeParse(
				JSON.parse(text.slice(PREFIX.length)),
			);
			if (
				!value.success ||
				value.data.slides.some(
					(slide) =>
						presentationSlideTextLength(slide) > OS_SLIDE_MAX_TEXT_CHARS,
				)
			)
				throw new Error("The clipboard does not contain valid slides.");
			const after = ctx.active()?.id;
			const { slides, images } = value.data;
			const fits = () =>
				!!state.deck &&
				state.deck.slides.length + slides.length <= OS_DECK_MAX_SLIDES;
			if (!fits())
				throw new Error(
					`This presentation can hold at most ${OS_DECK_MAX_SLIDES} slides.`,
				);
			const sources = new Map<string, string>();
			const copied = slides.map((slide) =>
				duplicateCanvasSlide(slide, slide.name),
			);
			for (const slide of copied) freezeChart(slide);
			const content = { kind: "presentation", deck: { slides: copied } };
			visitOutputImageSources(content, (ref) => {
				const index = ref.startsWith(IMAGE_PREFIX)
					? Number(ref.slice(IMAGE_PREFIX.length))
					: -1;
				const image = images[index];
				if (!image) throw new Error("A picture is missing from the clipboard.");
				sources.set(ref, image);
			});
			ctx.setMode(true);
			ctx.commitText();
			if (sources.size)
				ctx.message("Copying pictures into this presentation…", false, 6000);
			for (const [ref, source] of sources) {
				if (!ready() || !ctx.canWrite()) return;
				sources.set(ref, await storeImage(source));
			}
			if (!ready() || !ctx.canWrite()) return;
			if (!fits() || !state.deck?.slides.some((slide) => slide.id === after))
				throw new Error(
					"The destination changed. Choose where to paste and try again.",
				);
			visitOutputImageSources(content, (ref) => sources.get(ref));
			const chartSnapshots = copied.some((slide) =>
				slide.elements.some((element) => element.props?.sheetChartSnapshot),
			);
			placeSlides(copied, after);
			ctx.message(
				`${copied.length} ${copied.length === 1 ? "slide" : "slides"} pasted.${chartSnapshots ? " Sheet charts show their last saved values and are no longer linked." : ""}`,
				false,
				6000,
			);
		} catch (error) {
			if (!state.destroyed)
				ctx.message(
					`Slides could not be pasted. ${errorMessage(error)}`,
					true,
					6000,
				);
		} finally {
			pasting = false;
		}
	}

	ctx.button("copy-slides").onclick = () => void copy();
	const onCopy = (event: ClipboardEvent) => {
		if (nav.contains(event.target as Node)) void copy(event);
	};
	const onPaste = (event: ClipboardEvent) => {
		if (
			event.defaultPrevented ||
			(event.target as HTMLElement).closest(
				"input,textarea,select,[contenteditable],dialog",
			)
		)
			return;
		const text = event.clipboardData?.getData("text/plain");
		if (!text?.startsWith(PREFIX)) return;
		event.preventDefault();
		event.stopImmediatePropagation();
		void paste(text);
	};
	root.addEventListener("copy", onCopy);
	root.addEventListener("paste", onPaste, true);
	return () => {
		root.removeEventListener("copy", onCopy);
		root.removeEventListener("paste", onPaste, true);
	};
}

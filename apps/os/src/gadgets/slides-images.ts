import { isLargeEmbeddedImage } from "@tedix/api-contract/utils/os-output-assets";
import { OS_SLIDE_MAX_ELEMENTS } from "@tedix/api-contract/utils/os-output-limits";
import { errorMessage } from "@tedix/worker-kit/error-message";
import {
	fileToSlideImageSource,
	slideImageFile,
} from "../lib/slide-image-upload";
import type { OsPresentationElement } from "@tedix/api-contract/schemas/os-output-presentation";
import type { SlidesContext } from "./slides-context";
import { newSlideElement, updateElementGeometry } from "./slides-engine";
import { DECK_LOGO } from "./slides-inspector-deck";

/** The largest a new picture is drawn when it cannot go beside the text. */
const NEW_IMAGE = { width: 600, height: 450 };
const NEW_IMAGE_MIN = 200;

/** A picture's own size, at least large enough to grab; none if it is unreadable. */
async function pictureSize(source: string) {
	const image = new Image();
	if (typeof image.decode !== "function") return undefined;
	image.src = source;
	try {
		await image.decode();
	} catch {
		return undefined;
	}
	const { naturalWidth: width, naturalHeight: height } = image;
	if (!width || !height) return undefined;
	const scale = Math.max(1, NEW_IMAGE_MIN / Math.max(width, height));
	return { width: width * scale, height: height * scale };
}

/** Shrink a new picture's box to the picture, inside the right half of the slide. */
function shrinkToHalf(
	element: OsPresentationElement,
	size: { width: number; height: number },
) {
	const scale = Math.min(
		1,
		NEW_IMAGE.width / size.width,
		NEW_IMAGE.height / size.height,
	);
	const width = Math.round(size.width * scale),
		height = Math.round(size.height * scale);
	return {
		...element,
		width,
		height,
		x: Math.round(900 - width / 2),
		y: Math.round((675 - height) / 2),
	};
}

/**
 * Images on the slide: uploads, drops and pastes are stored with the file
 * and the deck names them by reference.
 */
export function createSlidesImages(ctx: SlidesContext) {
	const { state, bridge, root, stage, slot } = ctx;
	const imageInput = ctx.find<HTMLInputElement>("#image-file");
	let replacing: string | undefined;

	const storeImage = async (source: string) =>
		isLargeEmbeddedImage(source)
			? (
					await bridge.call<{ reference: string }>("outputs.uploadImage", {
						slot,
						dataUrl: source,
					})
				).reference
			: source;
	/** Apply a typed image source; a pasted embedded image is stored first. */
	const stored = (source: string, apply: (source: string) => void) => {
		if (!isLargeEmbeddedImage(source)) return apply(source);
		void storeImage(source).then(apply, (error) =>
			ctx.message(errorMessage(error), true, 6000),
		);
	};
	async function insertImage(file: File, at?: { x: number; y: number }) {
		const target = ctx.active()?.id;
		if (!ctx.canWrite() || !target) return;
		try {
			const source = await fileToSlideImageSource(file);
			const [src, size] = await Promise.all([
				storeImage(source),
				pictureSize(source),
			]);
			const slide = ctx.active();
			if (!ctx.canWrite() || state.destroyed) return;
			if (slide?.id !== target) {
				ctx.message(
					"The image was not inserted because you switched slides.",
					false,
					4000,
				);
				return;
			}
			if (slide.elements.length >= OS_SLIDE_MAX_ELEMENTS) {
				ctx.message("This slide has no room for another element.", true, 4000);
				return;
			}
			const type = file.type === "image/svg+xml" ? "svg" : "image";
			let element = newSlideElement(type, ctx.sameType(slide, type));
			element.src = src;
			element.text = file.name;
			element.style = { fit: "contain" };
			if (size) {
				element = shrinkToHalf(element, size);
				if (!at) element = ctx.placeFreely(element, size);
			}
			const deck = state.deck!;
			ctx.addElement(
				at
					? updateElementGeometry(element, {
							x: Math.max(
								0,
								Math.min(deck.width - element.width, at.x - element.width / 2),
							),
							y: Math.max(
								0,
								Math.min(
									deck.height - element.height,
									at.y - element.height / 2,
								),
							),
						})
					: element,
			);
		} catch (error) {
			ctx.message(errorMessage(error), true, 6000);
		}
	}
	/** Put a chosen image into an existing image, SVG or logo element, or the deck logo. */
	async function replaceImage(file: File, id: string) {
		if (!ctx.canWrite()) return;
		try {
			const src = await storeImage(await fileToSlideImageSource(file));
			if (id === DECK_LOGO) {
				if (!state.deck || !ctx.canWrite()) return;
				ctx.mutate(() => {
					state.deck = {
						...state.deck!,
						logo: {
							position: "top-right",
							showOnCover: false,
							...state.deck!.logo,
							src,
						},
					};
				});
				return;
			}
			const current = ctx
				.active()
				?.elements.find((element) => element.id === id);
			if (!current || !ctx.canWrite()) return;
			ctx.mutate(() =>
				ctx.updateElement({
					...current,
					src,
					text: current.type === "logo" ? current.text : file.name,
				}),
			);
		} catch (error) {
			ctx.message(errorMessage(error), true, 6000);
		}
	}
	function chooseImage(id?: string) {
		replacing = id;
		imageInput.click();
	}
	ctx.button("upload").onclick = () => chooseImage();
	imageInput.onchange = () => {
		const file = imageInput.files?.[0];
		if (file && replacing) void replaceImage(file, replacing);
		else if (file) void insertImage(file);
		replacing = undefined;
		imageInput.value = "";
	};
	stage.ondragover = (event) => {
		if (ctx.canWrite() && event.dataTransfer?.types.includes("Files"))
			event.preventDefault();
	};
	stage.ondrop = (event) => {
		const file = slideImageFile(event.dataTransfer);
		if (file && ctx.canWrite()) {
			event.preventDefault();
			const box = stage.getBoundingClientRect();
			const deck = state.deck;
			void insertImage(
				file,
				deck && box.width && box.height
					? {
							x: ((event.clientX - box.left) / box.width) * deck.width,
							y: ((event.clientY - box.top) / box.height) * deck.height,
						}
					: undefined,
			);
		}
	};
	const onPaste = (event: ClipboardEvent) => {
		const target = event.target as HTMLElement;
		if (target.closest("input,textarea,[contenteditable=true]")) return;
		const file = slideImageFile(event.clipboardData);
		if (file && ctx.canWrite()) {
			event.preventDefault();
			void insertImage(file);
		}
	};
	root.addEventListener("paste", onPaste);

	return {
		stored,
		storeImage,
		chooseImage,
		dispose() {
			root.removeEventListener("paste", onPaste);
		},
	};
}

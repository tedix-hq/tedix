import { isLargeEmbeddedImage } from "@tedix/api-contract/utils/os-output-assets";
import { errorMessage } from "@tedix/worker-kit/error-message";
import {
	fileToSlideImageSource,
	slideImageFile,
} from "../lib/slide-image-upload";
import type { SlidesContext } from "./slides-context";
import { newSlideElement } from "./slides-engine";
import { DECK_LOGO } from "./slides-inspector-deck";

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
	async function insertImage(
		file: File,
		source: "file" | "clipboard" = "file",
	) {
		if (!ctx.canWrite() || !ctx.active()) return;
		try {
			const src = await storeImage(await fileToSlideImageSource(file));
			const slide = ctx.active();
			if (!slide || !ctx.canWrite()) return;
			const type = file.type === "image/svg+xml" ? "svg" : "image";
			const element = newSlideElement(type, ctx.sameType(slide, type));
			element.src = src;
			element.text = file.name;
			if (source === "clipboard") element.style.fit = "contain";
			ctx.addElement(element);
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
		event.preventDefault();
	};
	stage.ondrop = (event) => {
		const file = slideImageFile(event.dataTransfer);
		if (file) {
			event.preventDefault();
			void insertImage(file);
		}
	};
	const onPaste = (event: ClipboardEvent) => {
		const target = event.target as HTMLElement;
		if (target.closest("input,textarea,[contenteditable=true]")) return;
		const file = slideImageFile(event.clipboardData);
		if (file) {
			event.preventDefault();
			void insertImage(file, "clipboard");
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

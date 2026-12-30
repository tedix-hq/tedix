import type { OsPresentationCanvasSlide } from "@tedix/api-contract/schemas/os-output-presentation";
import {
	presentationKeyTarget,
	presentationNavigation,
	visibleSlideIndices,
} from "../lib/presentation-navigation";
import type { SlidesContext } from "./slides-context";
import { restart } from "./slides-stage";

/** Full-screen presenting: slide navigation, the position pill and idle hiding. */
export function createSlidesPresent(ctx: SlidesContext) {
	const { state, bridge, presenter, presentStage, button } = ctx;
	const pill = ctx.find("#position");
	let presentedId: string | undefined;
	let speaker = false;
	let lastDeck: typeof state.deck;
	let lastIndex = -1;
	let idleTimer: ReturnType<typeof setTimeout> | undefined,
		pillTimer: ReturnType<typeof setTimeout> | undefined;
	const visible = () => visibleSlideIndices(state.deck?.slides ?? []);
	const currentIndex = () =>
		state.deck?.slides.findIndex((slide) => slide.id === ctx.active()?.id) ??
		-1;
	const go = (index: number | undefined) => {
		if (index !== undefined && index !== currentIndex()) ctx.selectSlide(index);
	};

	function renderPresentation() {
		const slideIndices = visible();
		if (!slideIndices.length) {
			button("exit").click();
			ctx.message("All slides are skipped.", true);
			return;
		}
		const slide = ctx.active();
		if (slide?.id !== presentedId) {
			if (presentedId && !ctx.stillMotion()) restart(presentStage, "switching");
			presentedId = slide?.id;
			pill.classList.add("show");
			clearTimeout(pillTimer);
			pillTimer = setTimeout(() => pill.classList.remove("show"), 1400);
		}
		ctx.paintCanvas(presentStage, slide);
		const index = currentIndex();
		const navigation = presentationNavigation(slideIndices, index);
		pill.textContent = navigation.label;
		button("previous").disabled = navigation.previous === undefined;
		button("next").disabled = navigation.next === undefined;
		if (
			speaker &&
			slide &&
			state.deck &&
			(lastDeck !== state.deck || lastIndex !== index)
		) {
			const preview = (source: OsPresentationCanvasSlide) => {
				const { notes: _notes, ...slide } = source;
				return { slide, logo: ctx.logoOf(source) };
			};
			const next =
				navigation.next === undefined
					? undefined
					: state.deck.slides[navigation.next];
			lastDeck = state.deck;
			lastIndex = index;
			bridge.present?.(true, "update", {
				index,
				count: state.deck.slides.length,
				slideIndices,
				current: preview(slide),
				next: next && preview(next),
				notes: slide.notes,
				theme: state.deck.theme,
			});
		}
	}
	/** Controls and the cursor fade away while the pointer rests. */
	function wake() {
		presenter.classList.remove("idle");
		clearTimeout(idleTimer);
		if (!presenter.hidden)
			idleTimer = setTimeout(() => presenter.classList.add("idle"), 2200);
	}
	function onKey(key: string) {
		go(
			presentationKeyTarget(
				key,
				presentationNavigation(visible(), currentIndex()),
			),
		);
	}
	const step = (by: number) => {
		if (presenter.hidden) go(currentIndex() + by);
		else onKey(by < 0 ? "ArrowLeft" : "ArrowRight");
	};

	button("slide-previous").onclick = () => step(-1);
	button("slide-next").onclick = () => step(1);
	function start(withSpeaker: boolean) {
		if (!visible().length) {
			ctx.message(
				state.deck?.slides.length
					? "All slides are skipped."
					: "There are no slides to present.",
				true,
			);
			return;
		}
		ctx.commitText();
		ctx.commitNotes();
		presentedId = undefined;
		lastDeck = undefined;
		speaker = withSpeaker;
		presenter.hidden = false;
		ctx.main.dataset.presenting = "";
		if (speaker) bridge.present?.(true, "open");
		else bridge.present?.(true);
		renderPresentation();
		presenter.focus({ preventScroll: true });
		wake();
	}
	button("present").onclick = () => start(false);
	button("speaker").hidden = !bridge.present;
	button("speaker").onclick = () => start(true);
	button("exit").onclick = () => {
		if (!presenter.hidden) bridge.present?.(false);
		presenter.hidden = true;
		delete ctx.main.dataset.presenting;
		clearTimeout(idleTimer);
		ctx.render();
		button(speaker ? "more" : "present").focus();
		speaker = false;
	};
	button("previous").onclick = () => step(-1);
	button("next").onclick = () => step(1);
	presentStage.onclick = () => step(1);
	presenter.onpointermove = wake;
	presenter.onpointerdown = wake;
	const onMessage = (event: MessageEvent) => {
		if (
			event.source !== window.parent ||
			event.data?.jsonrpc !== "2.0" ||
			event.data.method !== "tedix/present" ||
			presenter.hidden
		)
			return;
		const { active, index, speaker: status } = event.data.params ?? {};
		if (active === false) {
			button("exit").click();
			if (status === "blocked")
				ctx.message(
					navigator.userAgent.includes("TedixDesktop/")
						? "Update the Tedix app to open Speaker view."
						: "Allow pop-ups for Tedix to open Speaker view.",
					true,
				);
		} else if (speaker && Number.isInteger(index) && visible().includes(index))
			go(index);
	};
	window.addEventListener("message", onMessage);

	return {
		renderPresentation,
		step,
		onKey,
		wake,
		dispose() {
			window.removeEventListener("message", onMessage);
			if (!presenter.hidden) bridge.present?.(false);
			delete ctx.main.dataset.presenting;
			for (const timer of [idleTimer, pillTimer]) clearTimeout(timer);
		},
	};
}

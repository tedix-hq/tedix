import type { OsPresentationCanvasSlide } from "@tedix/api-contract/schemas/os-output-presentation";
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

	function renderPresentation() {
		const slide = ctx.active();
		if (slide?.id !== presentedId) {
			if (presentedId && !ctx.stillMotion()) restart(presentStage, "switching");
			presentedId = slide?.id;
			pill.classList.add("show");
			clearTimeout(pillTimer);
			pillTimer = setTimeout(() => pill.classList.remove("show"), 1400);
		}
		ctx.paintCanvas(presentStage, slide);
		const index = slide ? state.deck!.slides.indexOf(slide) : -1;
		pill.textContent = `${index + 1} / ${state.deck?.slides.length ?? 0}`;
		button("previous").disabled = index <= 0;
		button("next").disabled = index >= (state.deck?.slides.length ?? 0) - 1;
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
			const next = state.deck.slides[index + 1];
			lastDeck = state.deck;
			lastIndex = index;
			bridge.present?.(true, "update", {
				index,
				count: state.deck.slides.length,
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
	const step = (by: number) =>
		ctx.selectSlide((state.deck?.slides.indexOf(ctx.active()!) ?? 0) + by);
	const editor = [...ctx.main.children].filter(
		(child): child is HTMLElement =>
			child instanceof HTMLElement && child !== presenter,
	);

	button("slide-previous").onclick = () => step(-1);
	button("slide-next").onclick = () => step(1);
	function start(withSpeaker: boolean) {
		ctx.commitText();
		ctx.commitNotes();
		presentedId = undefined;
		lastDeck = undefined;
		speaker = withSpeaker;
		presenter.hidden = false;
		for (const child of editor) child.inert = true;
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
		for (const child of editor) child.inert = false;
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
				ctx.message("Allow pop-ups for Tedix to open Speaker view.", true);
		} else if (speaker && Number.isInteger(index)) ctx.selectSlide(index);
	};
	window.addEventListener("message", onMessage);

	return {
		renderPresentation,
		step,
		wake,
		dispose() {
			window.removeEventListener("message", onMessage);
			if (!presenter.hidden) bridge.present?.(false);
			for (const child of editor) child.inert = false;
			for (const timer of [idleTimer, pillTimer]) clearTimeout(timer);
		},
	};
}

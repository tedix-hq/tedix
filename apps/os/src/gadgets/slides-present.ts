import type { SlidesContext } from "./slides-context";
import { restart } from "./slides-stage";

/** Full-screen presenting: slide navigation, the position pill and idle hiding. */
export function createSlidesPresent(ctx: SlidesContext) {
	const { state, bridge, presenter, presentStage, button } = ctx;
	const pill = ctx.find("#position");
	let presentedId: string | undefined;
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

	button("slide-previous").onclick = () => step(-1);
	button("slide-next").onclick = () => step(1);
	button("present").onclick = () => {
		ctx.commitText();
		presentedId = undefined;
		presenter.hidden = false;
		bridge.present?.(true);
		renderPresentation();
		presenter.focus({ preventScroll: true });
		wake();
	};
	button("exit").onclick = () => {
		if (!presenter.hidden) bridge.present?.(false);
		presenter.hidden = true;
		clearTimeout(idleTimer);
		ctx.render();
		button("present").focus();
	};
	button("previous").onclick = () => step(-1);
	button("next").onclick = () => step(1);
	presentStage.onclick = () => step(1);
	presenter.onpointermove = wake;
	presenter.onpointerdown = wake;

	return {
		renderPresentation,
		step,
		wake,
		dispose() {
			for (const timer of [idleTimer, pillTimer]) clearTimeout(timer);
		},
	};
}

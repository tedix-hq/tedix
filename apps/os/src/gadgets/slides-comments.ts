import type { SlidePlace } from "@tedix/api-contract/schemas/os-output-comments";
import { slidePlaceOf } from "@tedix/api-contract/utils/comment-place";
import { slideElementBox } from "@tedix/api-contract/utils/presentation-style";
import { errorMessage } from "@/lib/orpc-error";
import {
	createEditorComments,
	EDITOR_COMMENTS_CSS,
	type EditorCommentsState,
} from "./editor-comments";
import { editorIcon } from "./editor-icons";
import type { SlidesContext } from "./slides-context";

const SLIDES_COMMENTS_CSS = `
.slides-comment-pins{position:absolute;inset:0;z-index:4;pointer-events:none}
.slides-comment-pin{position:absolute;display:inline-flex;align-items:center;gap:3px;min-width:24px;height:24px;padding:0 5px;translate:-60% -40%;border:1px solid #b87f00;border-radius:12px 12px 12px 3px;background:#ffd45c;color:#3a2a00;font:600 11px var(--tedix-font,system-ui,sans-serif);cursor:pointer;pointer-events:auto}
.slides-comment-pin.on{background:#f5b400;box-shadow:0 0 0 3px color-mix(in srgb,#f5b400 40%,transparent)}
.slides-comment-pin svg{width:13px;height:13px}
.slides-comments-button{display:inline-flex;align-items:center;justify-content:center;gap:3px}
.slides-thumb[data-comments]::after{content:attr(data-comments);position:absolute;left:2px;top:22px;min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:#ffd45c;color:#3a2a00;font-size:10px;font-weight:600;line-height:16px;text-align:center;pointer-events:none}
@media(pointer:coarse){.slides-comment-pin{min-width:36px;height:36px;justify-content:center}}
@media(max-width:600px){.slides-app #present{flex:none}.slides-app button.slides-comments-button{padding:0 2px}.slides-app .slides-bar-right{gap:1px}}
@media print{.slides-comment-pins{display:none}}${EDITOR_COMMENTS_CSS}`;

type About = Pick<SlidePlace, "slideId" | "elementId">;

/** Comments on a slide or one element of it, drawn as pins on the slide. */
export function createSlidesComments(
	ctx: SlidesContext,
	refreshAccessStatus: () => void,
) {
	const { state, stage, nav } = ctx;
	let revealed = 0;
	let writing: About | undefined;
	let drawn = "";
	const style = document.createElement("style");
	style.textContent = SLIDES_COMMENTS_CSS;
	const pins = document.createElement("div");
	pins.className = "slides-comment-pins";
	// A press on a pin is not a press on the element below it.
	pins.addEventListener("pointerdown", (event) => event.stopPropagation());
	pins.addEventListener("dblclick", (event) => event.stopPropagation());

	const comments = createEditorComments({
		call: (method, args) => ctx.bridge.call(method, args),
		className: "ghost slides-comments-button",
		say: (text, error) => ctx.message(text, error),
		reason: errorMessage,
		receive: (next, first) => receive(next, first),
		start: () => void start(),
	});

	/** Where the comments are in the deck as it is on screen. */
	const placed = () =>
		(comments.state?.threads ?? []).flatMap(({ id, slide }) => {
			const place = slide && state.deck && slidePlaceOf(state.deck, slide);
			return place ? [{ id, place }] : [];
		});

	function update() {
		const told = comments.state;
		const { deck } = state;
		if (!told || !deck) return;
		const all = placed();
		const order = ({ slideId, elementId, number }: SlidePlace) =>
			number * 1_000 +
			(elementId === undefined
				? 0
				: 1 +
					deck.slides
						.find(({ id }) => id === slideId)!
						.elements.findIndex(({ id }) => id === elementId));
		comments.report(
			all
				.toSorted((a, b) => order(a.place) - order(b.place))
				.map(({ id, place }) => ({
					id,
					label: `Slide ${place.number}`,
					text: place.text,
				})),
		);
		const marked = new Set(comments.shown().map(({ id }) => id));
		const shown = all.filter(({ id }) => marked.has(id));

		const perSlide = Map.groupBy(shown, ({ place }) => place.slideId);
		for (const item of nav.querySelectorAll<HTMLElement>(".slides-thumb")) {
			const count = perSlide.get(item.dataset.slideId ?? "")?.length;
			if (count) item.dataset.comments = String(count);
			else delete item.dataset.comments;
		}

		const slide = ctx.active();
		if (!slide) return pins.remove();
		if (pins.parentElement !== stage) stage.append(pins);
		const targets = Map.groupBy(
			perSlide.get(slide.id) ?? [],
			({ place }) => place.elementId ?? "",
		);
		if (told.writing && writing?.slideId === slide.id) {
			const target = writing.elementId ?? "";
			if (!targets.has(target)) targets.set(target, []);
		}
		const next = [...targets].flatMap(([elementId, threads]) => {
			const element = slide.elements.find(({ id }) => id === elementId);
			if (elementId && !element) return [];
			const box = element && slideElementBox(element);
			const ids = threads.map(({ id }) => id);
			return [
				{
					ids,
					name: element ? "this element" : "this slide",
					// Kept inside the slide, whose edges cut off what is beyond them.
					x: box ? Math.min(1185, Math.max(15, box.x + box.width)) : 1185,
					y: box ? Math.min(660, Math.max(12, box.y)) : 12,
					on: told.active
						? ids.includes(told.active)
						: told.writing && (writing?.elementId ?? "") === elementId,
				},
			];
		});
		const now = JSON.stringify(next);
		if (now === drawn) return;
		drawn = now;
		pins.replaceChildren(
			...next.map(({ ids, name, x, y, on }) => {
				const pin = document.createElement("button");
				pin.type = "button";
				pin.className = on ? "slides-comment-pin on" : "slides-comment-pin";
				pin.style.left = `${(x / 1200) * 100}%`;
				pin.style.top = `${(y / 675) * 100}%`;
				pin.innerHTML = editorIcon("comment");
				if (ids.length > 1) pin.append(String(ids.length));
				const label =
					ids.length === 1
						? `Comment on ${name}`
						: ids.length
							? `${ids.length} comments on ${name}`
							: `New comment on ${name}`;
				pin.title = label;
				pin.setAttribute("aria-label", label);
				pin.onclick = () => {
					// Another click goes on to the next comment at this place.
					const at = ids.indexOf(comments.state?.active ?? "");
					const id = ids[(at + 1) % ids.length];
					if (id) comments.focus(id);
				};
				return pin;
			}),
		);
	}

	function receive(next: EditorCommentsState, first: boolean) {
		refreshAccessStatus();
		if (first) {
			document.head.append(style);
			ctx.button("present").before(comments.toggle);
		}
		if (!next.writing) writing = undefined;
		if (next.reveal !== revealed) {
			revealed = next.reveal;
			const place = placed().find(({ id }) => id === next.active)?.place;
			const index = state.deck?.slides.findIndex(
				({ id }) => id === place?.slideId,
			);
			if (index !== undefined && index >= 0 && place) {
				if (ctx.active()?.id !== place.slideId) ctx.selectSlide(index);
				if (place.elementId && ctx.canWrite()) {
					ctx.selectOnly(place.elementId);
					ctx.render();
				}
			}
		}
		update();
	}

	/** Comment on the selected element, or on the slide when there is none. */
	async function start() {
		const slide = ctx.active();
		if (!comments.state?.canComment || !slide) return;
		const elementId = ctx.selected()?.id;
		// Others must be able to see what the comment is about.
		await ctx.flush();
		const place =
			!state.destroyed &&
			state.deck &&
			slidePlaceOf(state.deck, { slideId: slide.id, elementId });
		if (!place) return;
		writing = { slideId: slide.id, ...(elementId ? { elementId } : {}) };
		comments.begin({
			slide: writing as { slideId: string; elementId?: string },
			label: `Slide ${place.number}`,
			text: place.text,
		});
	}

	return {
		ready: comments.ready,
		update,
		start: () => void start(),
		get available() {
			return comments.state?.canComment === true;
		},
		stop() {
			comments.stop();
			pins.remove();
			style.remove();
		},
	};
}

import type {
	OsPresentationCanvasSlide,
	OsPresentationDeck,
	OsPresentationLogo,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { slideNavigationLabel } from "@tedix/api-contract/utils/presentation-label";
import { editorIcon } from "./editor-icons";
import { type SlidesContext } from "./slides-context";
import { slideContainsText } from "./slides-find";

/** Thumbnails drawn at once when a deck opens; the rest wait until seen. */
const EAGER_THUMBNAILS = 40;
const EASE = "cubic-bezier(0.2,0.8,0.2,1)";

export function createSlidesRail(ctx: SlidesContext) {
	const {
		state,
		main,
		nav,
		find,
		canWrite,
		active,
		selectSlide,
		duplicateSlide,
		deleteSlide,
		moveSlide,
		logoOf,
		paintCanvas,
		stillMotion,
	} = ctx;
	const slideSearch = find<HTMLInputElement>("#slide-search");
	const slideMatches = find("#slide-matches");
	let railOrder: string | undefined, railCurrent: string | undefined;
	let chosen = new Set<string>();
	let anchor: string | undefined;
	const thumbs = new Map<
		string,
		{
			item: HTMLElement;
			select: HTMLButtonElement;
			number: HTMLElement;
			canvas: HTMLElement;
			caption: HTMLElement;
			slide?: OsPresentationCanvasSlide;
			theme?: OsPresentationDeck["theme"];
			index?: number;
			logo?: OsPresentationLogo;
			label?: string;
			/** In or near the visible part of the slide list. */
			near?: boolean;
		}
	>();
	// A long deck draws the first thumbnails at once and the rest as they
	// come into view, so opening 500 slides does not draw 500 slides.
	const thumbWatch =
		typeof IntersectionObserver === "function"
			? new IntersectionObserver(
					(entries) => {
						for (const { target, isIntersecting } of entries) {
							const entry = thumbs.get(
								(target as HTMLElement).dataset.slideId ?? "",
							);
							if (!entry) continue;
							entry.near = isIntersecting;
							if (isIntersecting) paintThumb(entry);
						}
					},
					{ root: nav, rootMargin: "600px 0px" },
				)
			: undefined;
	function paintThumb(entry: {
		item: HTMLElement;
		canvas: HTMLElement;
		slide?: OsPresentationCanvasSlide;
		theme?: OsPresentationDeck["theme"];
		index?: number;
		logo?: OsPresentationLogo;
	}) {
		const slide = state.deck?.slides.find(
			(row) => row.id === entry.item.dataset.slideId,
		);
		const index = slide ? state.deck?.slides.indexOf(slide) : undefined;
		if (
			!slide ||
			(entry.slide === slide &&
				entry.theme === state.deck?.theme &&
				entry.index === index &&
				entry.logo === logoOf(slide))
		)
			return;
		paintCanvas(entry.canvas, slide);
		entry.slide = slide;
		entry.theme = state.deck?.theme;
		entry.index = index;
		entry.logo = logoOf(slide);
	}
	slideSearch.oninput = () => filterRail();
	slideSearch.onkeydown = (event) => {
		if (event.key === "Escape" && slideSearch.value) {
			event.preventDefault();
			slideSearch.value = "";
			filterRail();
		} else if (event.key === "Enter") {
			// Enter opens the first matching slide.
			event.preventDefault();
			const first = (state.deck?.slides ?? []).findIndex(
				(slide) => !thumbs.get(slide.id)?.item.hidden,
			);
			if (first >= 0) selectSlide(first, true);
		} else return;
		event.stopPropagation();
	};
	const visibleSlides = () =>
		(state.deck?.slides ?? []).filter(
			(slide) => !thumbs.get(slide.id)?.item.hidden,
		);

	function markSelected() {
		const current = active()?.id;
		for (const [id, entry] of thumbs) {
			entry.item.classList.toggle("current", current === id);
			entry.item.classList.toggle("chosen", chosen.has(id));
			entry.select.setAttribute("aria-pressed", String(chosen.has(id)));
			entry.select.tabIndex = current === id ? 0 : -1;
		}
	}

	function choose(
		index: number,
		event: MouseEvent | KeyboardEvent,
		focus: boolean,
	) {
		const slide = state.deck?.slides[index];
		if (!slide) return;
		const { id } = slide;
		const visible = visibleSlides();
		const start = visible.findIndex((row) => row.id === anchor);
		const end = visible.indexOf(slide);
		let selection: Set<string>;
		let from = id;
		if (event.shiftKey && start >= 0 && end >= 0) {
			selection = new Set(
				visible
					.slice(Math.min(start, end), Math.max(start, end) + 1)
					.map((row) => row.id),
			);
			from = anchor!;
		} else if (event.metaKey || event.ctrlKey) {
			selection = new Set(chosen);
			if (selection.has(id) && selection.size > 1) selection.delete(id);
			else selection.add(id);
		} else selection = new Set([id]);
		selectSlide(index, focus);
		chosen = selection;
		anchor = from;
		markSelected();
	}

	// Quick actions that float above the selection.
	function thumb(id: string) {
		const item = document.createElement("div");
		item.className = "slides-thumb";
		item.dataset.slideId = id;
		item.draggable = canWrite();
		const number = document.createElement("span");
		number.className = "slides-thumb-number";
		number.setAttribute("aria-hidden", "true");
		const select = document.createElement("button");
		select.className = "slides-thumbnail";
		const canvas = document.createElement("div");
		canvas.className = "slides-thumb-canvas";
		const caption = document.createElement("span");
		caption.className = "slides-thumb-caption";
		caption.setAttribute("aria-hidden", "true");
		select.append(canvas, caption);
		const actions = document.createElement("div");
		actions.className = "slides-thumb-actions";
		for (const [name, label, glyphName] of [
			["duplicate", "Duplicate slide", "copy"],
			["delete", "Delete slide", "trash"],
		] as const) {
			const action = document.createElement("button");
			action.dataset.act = name;
			action.title = label;
			action.innerHTML = editorIcon(glyphName);
			action.onclick = () => {
				if (name === "duplicate") duplicateSlide(id);
				else deleteSlide(id);
				const current = active();
				if (current) thumbs.get(current.id)?.select.focus();
			};
			actions.append(action);
		}
		item.append(number, select, actions);
		const index = () =>
			state.deck?.slides.findIndex((slide) => slide.id === id) ?? 0;
		select.onclick = (event) => choose(index(), event, false);
		select.onkeydown = (event) => {
			const visible = (state.deck?.slides ?? []).flatMap((slide, at) =>
				thumbs.get(slide.id)?.item.hidden ? [] : [at],
			);
			const at = index();
			const by =
				event.key === "ArrowDown" || event.key === "ArrowRight"
					? 1
					: event.key === "ArrowUp" || event.key === "ArrowLeft"
						? -1
						: 0;
			if (by && event.altKey) {
				if (!item.draggable) return;
				moveSlide(id, at + by);
				thumbs.get(id)?.select.focus();
			} else if (by)
				choose(visible[visible.indexOf(at) + by] ?? at, event, true);
			else if (event.key === "Home") choose(visible[0] ?? at, event, true);
			else if (event.key === "End") choose(visible.at(-1) ?? at, event, true);
			else if (
				(event.metaKey || event.ctrlKey) &&
				event.key.toLowerCase() === "a"
			) {
				chosen = new Set(visibleSlides().map((slide) => slide.id));
				markSelected();
			} else if (
				(event.metaKey || event.ctrlKey) &&
				event.key.toLowerCase() === "d"
			) {
				duplicateSlide(id);
				const copy = state.deck?.slides[index() + 1];
				if (copy) thumbs.get(copy.id)?.select.focus();
			} else if (event.key === "Delete" || event.key === "Backspace") {
				const at = index();
				deleteSlide(id);
				const next =
					state.deck?.slides[Math.min(at, state.deck.slides.length - 1)];
				if (next) thumbs.get(next.id)?.select.focus();
			} else return;
			event.preventDefault();
			event.stopPropagation();
		};
		item.ondragstart = (event) => {
			if (!item.draggable) {
				event.preventDefault();
				return;
			}
			event.dataTransfer?.setData("application/x-tedix-slide", id);
			if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
		};
		const after = (event: DragEvent) => {
			const box = item.getBoundingClientRect();
			return event.clientY > box.top + box.height / 2;
		};
		item.ondragover = (event) => {
			if (
				!item.draggable ||
				!event.dataTransfer?.types.includes("application/x-tedix-slide")
			)
				return;
			event.preventDefault();
			item.dataset.drop = after(event) ? "after" : "before";
		};
		item.ondragleave = (event) => {
			if (
				!(event.relatedTarget instanceof Node) ||
				!item.contains(event.relatedTarget)
			)
				delete item.dataset.drop;
		};
		item.ondragend = () => {
			for (const row of nav.querySelectorAll<HTMLElement>("[data-drop]"))
				delete row.dataset.drop;
		};
		item.ondrop = (event) => {
			delete item.dataset.drop;
			const moved = event.dataTransfer?.getData("application/x-tedix-slide");
			if (!moved || !item.draggable) return;
			event.preventDefault();
			const from =
				state.deck?.slides.findIndex((slide) => slide.id === moved) ?? -1;
			if (from < 0) return;
			let to = index() + (after(event) ? 1 : 0);
			if (from < to) to--;
			moveSlide(moved, to);
		};
		return { item, select, number, canvas, caption };
	}
	/** Keep one thumbnail per slide, repainting only slides that changed. */
	function renderRail() {
		const slides = state.deck?.slides ?? [];
		const order = slides.map((slide) => slide.id).join("\n");
		const reflow = order !== railOrder;
		const animate =
			reflow &&
			railOrder !== undefined &&
			!stillMotion() &&
			typeof nav.animate === "function";
		const tops = new Map<string, number>();
		if (animate)
			for (const [id, entry] of thumbs)
				tops.set(id, entry.item.getBoundingClientRect().top);
		if (reflow && !thumbs.size) nav.replaceChildren();
		const current = active()?.id;
		let previous: Element | null = null;
		slides.forEach((slide, index) => {
			let entry = thumbs.get(slide.id);
			if (!entry) {
				entry = thumb(slide.id);
				thumbs.set(slide.id, entry);
				if (animate) entry.item.classList.add("entering");
				thumbWatch?.observe(entry.item);
			}
			if (
				(entry.slide !== slide ||
					entry.theme !== state.deck?.theme ||
					entry.logo !== logoOf(slide)) &&
				(!thumbWatch ||
					index < EAGER_THUMBNAILS ||
					entry.near ||
					current === slide.id)
			) {
				paintCanvas(entry.canvas, slide);
				entry.slide = slide;
				entry.theme = state.deck?.theme;
				entry.logo = logoOf(slide);
			}
			const caption = slideNavigationLabel(slide);
			if (entry.caption.textContent !== caption)
				entry.caption.textContent = caption;
			entry.item.toggleAttribute("data-skipped", !!slide.skipped);
			const label = `Slide ${index + 1}: ${caption}${slide.skipped ? " (skipped)" : ""}`;
			if (entry.label !== label) {
				entry.label = label;
				entry.number.textContent = String(index + 1);
				entry.select.setAttribute("aria-label", label);
				entry.select.title = slide.skipped ? `${caption} (skipped)` : caption;
				for (const action of entry.item.querySelectorAll<HTMLButtonElement>(
					"[data-act]",
				))
					action.setAttribute(
						"aria-label",
						`${action.title} ${index + 1}: ${caption}`,
					);
			}
			if (reflow) {
				if (!previous) {
					if (nav.firstChild !== entry.item) nav.prepend(entry.item);
				} else if (previous.nextSibling !== entry.item)
					previous.after(entry.item);
				previous = entry.item;
			}
		});
		if (reflow) {
			const keep = new Set(slides.map((slide) => slide.id));
			for (const [id, entry] of thumbs)
				if (!keep.has(id)) {
					thumbWatch?.unobserve(entry.item);
					entry.item.remove();
					thumbs.delete(id);
				}
			railOrder = order;
		}
		if (animate)
			for (const [id, top] of tops) {
				const item = thumbs.get(id)?.item;
				const shift = item ? top - item.getBoundingClientRect().top : 0;
				if (item && Math.abs(shift) > 1)
					item.animate(
						[{ transform: `translateY(${shift}px)` }, { transform: "none" }],
						{ duration: 240, easing: EASE },
					);
			}
		if (current !== railCurrent) {
			railCurrent = current;
			anchor = current;
			chosen = new Set(current ? [current] : []);
			if (current)
				thumbs.get(current)?.item.scrollIntoView?.({ block: "nearest" });
		}
		filterRail();
		markSelected();
	}
	/** Show only the slides that match the search; reordering waits until it is cleared. */
	function filterRail() {
		const query = slideSearch.value.trim().toLowerCase();
		let found = 0;
		for (const slide of state.deck?.slides ?? []) {
			const entry = thumbs.get(slide.id);
			if (!entry) continue;
			const match = !query || slideContainsText(slide, query);
			if (match) found++;
			entry.item.hidden = !match;
			entry.item.draggable = canWrite() && !query;
		}
		const text = query
			? `${found} of ${state.deck?.slides.length ?? 0} slides match`
			: "";
		if (slideMatches.textContent !== text) slideMatches.textContent = text;
		main.toggleAttribute("data-searching", !!query);
	}

	function resetRail() {
		thumbs.clear();
		railOrder = undefined;
		railCurrent = anchor = undefined;
		chosen.clear();
		nav.replaceChildren();
	}
	return {
		renderRail,
		selectedSlides: () => {
			const selected = visibleSlides().filter((slide) => chosen.has(slide.id));
			return selected.length ? selected : active() ? [active()!] : [];
		},
		resetRail,
		focusThumb: (id: string) => thumbs.get(id)?.select.focus(),
		thumbCaption: (id: string) => thumbs.get(id)?.caption.textContent,
		markLandedSlides() {
			for (const [id, entry] of thumbs)
				entry.item.classList.toggle("landed", state.lit.has(id));
		},
		disconnectRail: () => thumbWatch?.disconnect(),
	};
}

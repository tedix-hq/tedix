import {
	OsPresentationCanvasSlideSchema,
	presentationSlideTextLength,
	type OsPresentationCanvasSlide,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { OS_SLIDE_MAX_TEXT_CHARS } from "@tedix/api-contract/utils/os-output-limits";
import { slideNameFollowsTitle } from "@tedix/api-contract/utils/presentation-label";
import {
	mapSlideLinkText,
	slideTextWithoutLinks,
} from "@tedix/api-contract/utils/presentation-links";
import type { SlidesContext } from "./slides-context";

function mapSlideText(
	slide: OsPresentationCanvasSlide,
	map: (text: string) => string,
	inline = (text: string) => mapSlideLinkText(text, map),
) {
	const optional = (text: string | undefined) =>
		text === undefined ? text : map(text);
	const hasTitle = slide.elements.some(
		(element) => element.type === "title" && element.text?.trim(),
	);
	const name =
		hasTitle && slideNameFollowsTitle(slide) ? slide.name : map(slide.name);
	let changed = name !== slide.name;
	const elements = slide.elements.map((element) => {
		const mapInline = (text: string | undefined) =>
			text === undefined ? text : inline(text);
		const text = ["image", "svg", "logo"].includes(element.type)
			? optional(element.text)
			: mapInline(element.text);
		const props = element.props;
		const eyebrow = mapInline(props?.eyebrow);
		const title = mapInline(props?.title);
		const body = mapInline(props?.body);
		const label = optional(props?.label);
		let cellsChanged = false;
		const rows = props?.rows?.map((row) =>
			row.map((cell) => {
				const next = map(cell);
				cellsChanged ||= next !== cell;
				return next;
			}),
		);
		if (
			text === element.text &&
			eyebrow === props?.eyebrow &&
			title === props?.title &&
			body === props?.body &&
			label === props?.label &&
			!cellsChanged
		)
			return element;
		changed = true;
		return {
			...element,
			text,
			props: props && { ...props, eyebrow, title, body, label, rows },
		};
	});
	const notes = optional(slide.notes);
	return changed || notes !== slide.notes
		? { ...slide, name, notes, elements }
		: slide;
}

export function slideContainsText(
	slide: OsPresentationCanvasSlide,
	query: string,
) {
	let matched = false;
	const check = (text: string) => {
		matched ||= text.toLowerCase().includes(query);
		return text;
	};
	mapSlideText(slide, check, (text) => {
		check(slideTextWithoutLinks(text));
		return text;
	});
	return matched;
}

export function createSlidesFind(ctx: SlidesContext) {
	const { state, find, button } = ctx;
	const bar = find("#slides-find");
	const search = find<HTMLInputElement>("#find-text");
	const replacement = find<HTMLInputElement>("#replace-text");
	const count = find("#find-count");
	const one = button("replace-one");
	const all = button("replace-all");
	const previous = button("find-previous");
	const next = button("find-next");
	let scannedDeck: typeof state.deck;
	let matches: number[] = [];
	let current = 0;
	let replaced = "";
	let remaining = 0;

	const pattern = () =>
		new RegExp(search.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");

	function refresh() {
		button("show-find").disabled = !state.available;
		if (bar.hidden) return;
		if (scannedDeck !== state.deck) {
			scannedDeck = state.deck;
			matches = [];
			if (search.value) {
				const query = pattern();
				state.deck?.slides.forEach((slide, index) => {
					mapSlideText(slide, (text) => {
						for (const _match of text.matchAll(query)) matches.push(index);
						return text;
					});
				});
			}
			if (current >= matches.length) current = 0;
			// Undo brought them back, so nothing is replaced any more.
			if (matches.length > remaining) replaced = "";
		}
		count.textContent = [
			search.value
				? matches.length
					? `${current + 1} of ${matches.length}`
					: "No results"
				: "",
			replaced,
		]
			.filter(Boolean)
			.join(" · ");
		previous.disabled = next.disabled = !matches.length;
		one.disabled = all.disabled = !matches.length || !ctx.canWrite();
	}

	function go(index: number) {
		if (!matches.length) return;
		current = (index + matches.length) % matches.length;
		const slide = matches[current]!;
		if (state.deck?.slides[slide] !== ctx.active()) ctx.selectSlide(slide);
		refresh();
	}

	function replace(every: boolean) {
		if (!ctx.canWrite() || !state.deck || !matches.length) return;
		ctx.commitText();
		refresh();
		if (!matches.length) return;
		const query = pattern();
		const value = replacement.value;
		let index = 0;
		let resume = current;
		let total = 0;
		const deck = state.deck;
		const limit = new Error(
			"These replacements would exceed a slide’s text limits or leave its name empty.",
		);
		let slides: OsPresentationCanvasSlide[];
		try {
			slides = deck.slides.map((slide, at) => {
				if (!every && at !== matches[current]) return slide;
				if (!every) index = matches.indexOf(at);
				let growth = 0;
				const updated = mapSlideText(slide, (text) => {
					const first = index;
					let end: number | undefined;
					const result = text.replace(
						query,
						(match: string, offset: number) => {
							if (!every && index++ !== current) return match;
							total++;
							growth += value.length - match.length;
							if (growth > OS_SLIDE_MAX_TEXT_CHARS) throw limit;
							end = offset + value.length;
							return value;
						},
					);
					if (!every && end !== undefined) {
						resume = first;
						for (const match of result.matchAll(query)) {
							if (match.index >= end) break;
							resume++;
						}
					}
					return result;
				});
				if (
					updated !== slide &&
					(presentationSlideTextLength(updated) > OS_SLIDE_MAX_TEXT_CHARS ||
						!OsPresentationCanvasSlideSchema.safeParse(updated).success)
				)
					throw limit;
				return updated;
			});
		} catch (error) {
			if (error !== limit) throw error;
			ctx.message(limit.message, true, 6000);
			return;
		}
		replaced = `${total} ${total === 1 ? "match" : "matches"} replaced`;
		remaining = Infinity;
		if (slides.some((slide, at) => slide !== deck.slides[at]))
			ctx.mutate(() => {
				state.deck = { ...deck, slides };
			});
		refresh();
		remaining = matches.length;
		if (!every) go(resume);
	}

	function close() {
		bar.hidden = true;
		ctx.stage.focus({ preventScroll: true });
	}
	function findMatches() {
		scannedDeck = undefined;
		current = 0;
		replaced = "";
		refresh();
		const first = matches.indexOf(
			state.deck?.slides.indexOf(ctx.active()!) ?? -1,
		);
		go(Math.max(0, first));
	}
	function show() {
		if (!state.available || !state.deck) return;
		ctx.commitText();
		if (ctx.editable) ctx.setMode(true);
		if (bar.hidden && find<HTMLInputElement>("#slide-search").value)
			search.value = find<HTMLInputElement>("#slide-search").value;
		bar.hidden = false;
		find("#replace-row").hidden = !ctx.editable;
		findMatches();
		search.focus();
		search.select();
	}
	button("show-find").onclick = show;
	button("close-find").onclick = close;
	search.oninput = findMatches;
	previous.onclick = () => go(current - 1);
	next.onclick = () => go(current + 1);
	one.onclick = () => replace(false);
	all.onclick = () => replace(true);
	bar.onkeydown = (event) => {
		if (event.isComposing) return;
		if (event.key === "Escape") close();
		else if (event.key === "Enter" && event.target === search)
			go(current + (event.shiftKey ? -1 : 1));
		else if (event.key === "Enter" && event.target === replacement) one.click();
		else return;
		event.preventDefault();
		event.stopPropagation();
	};

	return { refresh, show };
}

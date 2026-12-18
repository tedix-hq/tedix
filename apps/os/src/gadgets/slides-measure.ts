import { slideElementMarkup } from "@tedix/api-contract/utils/presentation-style";
import { LANDED_SHOWN_MS } from "../lib/landed-changes";
import { addedWordRanges } from "../lib/word-diff";
import type { SlidesContext } from "./slides-context";

/**
 * Reads what is drawn on the stage: the height auto-height text really takes,
 * and the words someone else just added, lit up for a moment.
 */
export function createSlidesMeasure(ctx: SlidesContext) {
	const { state, stage, stageNodes } = ctx;
	let wordsTimer: ReturnType<typeof setTimeout> | undefined;

	/**
	 * Store the drawn height of auto-height text on this slide, so snapping,
	 * the selection box and exports know how tall it is. Runs only after the
	 * person's own edit, so opening a deck never changes it.
	 */
	function recordAutoHeights() {
		const slide = ctx.active();
		const scale = stage.getBoundingClientRect().height / 675;
		if (!slide || !ctx.canWrite() || !(scale > 0)) return;
		const next = slide.elements.flatMap((element) => {
			if (!element.props?.autoHeight) return [];
			const node = stageNodes.get(element.id)?.node;
			const drawn = node ? Math.round(node.offsetHeight / scale) : 0;
			const height = Math.min(900, drawn);
			return height > 0 && height !== element.height
				? [{ ...element, height }]
				: [];
		});
		if (next.length) ctx.updateElements(next);
	}
	/**
	 * Light up the words someone else just added, without touching the slide's
	 * markup: a CSS highlight over ranges of the drawn text. Browsers without
	 * highlights still show the element's own glow.
	 */
	function markWords() {
		const pending = state.words;
		state.words = new Map();
		const registry = globalThis as {
			CSS?: { highlights?: Map<string, unknown> };
			Highlight?: new (...ranges: Range[]) => unknown;
		};
		const highlights = registry.CSS?.highlights,
			Highlight = registry.Highlight;
		if (!highlights || !Highlight) return;
		const ranges: Range[] = [];
		for (const [id, before] of pending) {
			const node = stageNodes.get(id)?.node;
			if (!node) continue;
			const probe = document.createElement("div");
			probe.innerHTML = slideElementMarkup(
				before,
				"canvas",
				ctx.context.appearance,
			);
			const text = node.textContent ?? "";
			const added = addedWordRanges(probe.textContent ?? "", text);
			if (!added.length) continue;
			// Walk the drawn text once, cutting a range for each added stretch.
			const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
			let offset = 0,
				current: Node | null;
			const spots: Array<[Node, number]> = [];
			while ((current = walker.nextNode())) {
				spots.push([current, offset]);
				offset += current.textContent?.length ?? 0;
			}
			const at = (position: number): [Node, number] | undefined => {
				for (let index = spots.length - 1; index >= 0; index--) {
					const [textNode, start] = spots[index]!;
					if (position >= start) return [textNode, position - start];
				}
			};
			for (const [start, end] of added) {
				const from = at(start),
					to = at(end);
				if (!from || !to) continue;
				const range = document.createRange();
				range.setStart(...from);
				range.setEnd(...to);
				ranges.push(range);
			}
		}
		if (!ranges.length) return;
		highlights.set("slides-added", new Highlight(...ranges));
		clearTimeout(wordsTimer);
		wordsTimer = setTimeout(
			() => highlights.delete("slides-added"),
			LANDED_SHOWN_MS + 1_600,
		);
	}

	return {
		recordAutoHeights,
		markWords,
		dispose() {
			clearTimeout(wordsTimer);
		},
	};
}

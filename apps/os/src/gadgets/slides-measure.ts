import type {
	OsPresentationElement,
	OsPresentationElementType,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { slideElementMarkup } from "@tedix/api-contract/utils/presentation-style";
import { LANDED_SHOWN_MS } from "../lib/landed-changes";
import { slideRoom, type SlideBox } from "../lib/slide-room";
import { addedWordRanges } from "../lib/word-diff";
import type { SlidesContext } from "./slides-context";

/** Text without a frame of its own: only its words take up room. */
const PLAIN_TEXT: OsPresentationElementType[] = [
	"title",
	"subtitle",
	"text",
	"bullet",
	"sectionLabel",
];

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
	/** What the slide shows now: the drawn words of a text, the box of the rest. */
	function drawnBoxes(): SlideBox[] {
		const canvas = stage.getBoundingClientRect();
		const scale = canvas.height / 675;
		if (!(scale > 0)) return [];
		return [...stageNodes.values()].flatMap(({ node, element }) => {
			const rects: DOMRect[] = [];
			if (!element || !PLAIN_TEXT.includes(element.type))
				rects.push(node.getBoundingClientRect());
			else {
				const texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
				while (texts.nextNode()) {
					const range = document.createRange();
					range.selectNodeContents(texts.currentNode);
					rects.push(...range.getClientRects());
				}
			}
			const seen = rects.filter((rect) => rect.width && rect.height);
			if (!seen.length) return [];
			const left = Math.min(...seen.map((rect) => rect.left)),
				top = Math.min(...seen.map((rect) => rect.top));
			return [
				{
					x: (left - canvas.left) / scale,
					y: (top - canvas.top) / scale,
					width: (Math.max(...seen.map((rect) => rect.right)) - left) / scale,
					height: (Math.max(...seen.map((rect) => rect.bottom)) - top) / scale,
				},
			];
		});
	}
	/**
	 * Move a new picture or chart beside or below what the slide already shows,
	 * so it does not cover the text, at most as large as `size`. An empty or a
	 * full slide keeps the usual place.
	 */
	function placeFreely(
		element: OsPresentationElement,
		size: { width: number; height: number } = element,
	): OsPresentationElement {
		const taken = drawnBoxes();
		const room = taken.length ? slideRoom(taken, size) : undefined;
		return room ? { ...element, ...room } : element;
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
		placeFreely,
		dispose() {
			clearTimeout(wordsTimer);
		},
	};
}

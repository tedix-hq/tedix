import { describe, expect, it } from "vite-plus/test";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { blocksFromRichText } from "./os-document";
import {
	applyOutputPatch,
	OutputPatchError,
	type OutputPatch,
} from "./output-patch";
import { projectPresentationDeck } from "./presentation-patch";
type Deck = Extract<OsOutputContent, { kind: "presentation" }>;

const options = {
	documentBlocks: blocksFromRichText,
	presentationSlides: projectPresentationDeck,
};
const element = (id: string, text: string, x = 0) => ({
	id,
	type: "text" as const,
	x,
	y: 0,
	width: 100,
	height: 40,
	text,
});
const deck = (
	slides: Array<{ id: string; elements: ReturnType<typeof element>[] }>,
): Deck => {
	const body = {
		width: 1200,
		height: 675,
		activeSlideId: slides[0]!.id,
		slides: slides.map((slide) => ({
			...slide,
			name: slide.id,
			layout: "blank" as const,
			background: "#ffffff",
		})),
	};
	return OsOutputContentSchema.parse({
		kind: "presentation",
		slides: [],
		deck: body,
	}) as Deck;
};

describe("changed-only patches", () => {
	it("refuses a patch that does not fit the content", () => {
		const base = deck([{ id: "s1", elements: [element("a", "A")] }]);
		const bad: OutputPatch["ops"][] = [
			[
				{
					op: "set",
					path: ["deck", "slides", { id: "gone" }, "name"],
					value: "x",
				},
			],
			[{ op: "set", path: ["kind"], value: "sheet" }],
			[{ op: "set", path: [], value: {} }],
			[{ op: "set", path: ["__proto__", "polluted"], value: true }],
			[{ op: "set", path: ["deck", "constructor", "x"], value: true }],
			[{ op: "unset", path: ["deck", "slides", { id: "s1" }] }],
			[{ op: "arrange", path: ["deck", "slides"], order: ["s1", "s1"] }],
			[{ op: "arrange", path: ["deck", "slides"], order: ["s2"] }],
			[
				{
					op: "arrange",
					path: ["deck", "slides"],
					order: ["s1"],
					insert: [{ id: "s1" }],
				},
			],
			[
				{
					op: "splice",
					path: ["deck", "slides"],
					hunks: [{ at: 1, remove: 1, insert: [] }],
				},
			],
			[
				{
					op: "splice",
					path: ["deck", "slides"],
					hunks: [
						{ at: 1, remove: 0, insert: [] },
						{ at: 0, remove: 0, insert: [] },
					],
				},
			],
		];
		for (const ops of bad)
			expect(() =>
				applyOutputPatch(base, { kind: "presentation", ops }, options),
			).toThrow(OutputPatchError);
		expect(() =>
			applyOutputPatch(base, { kind: "sheet", ops: [] }, options),
		).toThrow(/patch is for a sheet/);
		expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
	});
});

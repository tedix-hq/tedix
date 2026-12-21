import { expect, it } from "vite-plus/test";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import {
	applyOutputPatch,
	OutputPatchError,
	type OutputPatchOp,
} from "./output-patch";

it("rejects patches that do not fit the presentation", () => {
	const base = OsOutputContentSchema.parse({
		kind: "presentation",
		slides: [],
		deck: {
			width: 1200,
			height: 675,
			activeSlideId: "s1",
			slides: [
				{
					id: "s1",
					name: "Slide",
					layout: "blank",
					background: "#ffffff",
					elements: [],
				},
			],
		},
	});
	const bad: OutputPatchOp[] = [
		{
			op: "set",
			path: ["deck", "slides", { id: "gone" }, "name"],
			value: "x",
		},
		{ op: "set", path: ["kind"], value: "sheet" },
		{ op: "set", path: [], value: {} },
		{ op: "set", path: ["__proto__", "polluted"], value: true },
		{ op: "set", path: ["deck", "constructor", "x"], value: true },
		{ op: "unset", path: ["deck", "slides", { id: "s1" }] },
		{ op: "arrange", path: ["deck", "slides"], order: ["s1", "s1"] },
		{ op: "arrange", path: ["deck", "slides"], order: ["s2"] },
		{
			op: "arrange",
			path: ["deck", "slides"],
			order: ["s1"],
			insert: [{ id: "s1" }],
		},
		{
			op: "splice",
			path: ["deck", "slides"],
			hunks: [{ at: 1, remove: 1, insert: [] }],
		},
		{
			op: "splice",
			path: ["deck", "slides"],
			hunks: [
				{ at: 1, remove: 0, insert: [] },
				{ at: 0, remove: 0, insert: [] },
			],
		},
	];
	for (const op of bad)
		expect(
			() => applyOutputPatch(base, { kind: "presentation", ops: [op] }),
			JSON.stringify(op),
		).toThrow(OutputPatchError);
	expect(() => applyOutputPatch(base, { kind: "sheet", ops: [] })).toThrow(
		OutputPatchError,
	);
	expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
});

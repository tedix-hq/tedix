import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { describe, expect, it } from "vite-plus/test";
import { createLandedChanges } from "./landed-changes";

type Doc = Extract<OsOutputContent, { kind: "document" }>;
const doc = (...texts: string[]): Doc => ({
	kind: "document",
	blocks: [],
	richText: {
		type: "doc",
		content: texts.map((text) => ({
			type: "paragraph",
			content: [{ type: "text", text }],
		})),
	},
});
const texts = (content: Doc | undefined) =>
	content?.richText!.content.map((node) => node.content![0]!.text);

describe("changes someone else made to an open file", () => {
	it("takes an agent's change set back out and keeps what the person edited since", () => {
		const landed = createLandedChanges<Doc>();
		expect(landed.undoable).toBe(false);
		landed.add(doc("one", "two", "three"), doc("one", "TWO", "three"), true);
		expect(landed.undoable).toBe(true);
		expect(texts(landed.undo(doc("one", "TWO", "three, mine")))).toEqual([
			"one",
			"two",
			"three, mine",
		]);
		expect(landed.undoable).toBe(false);
		expect(landed.undo(doc("one"))).toBeUndefined();
	});

	it("keeps the person's later words where they edited what the agent changed", () => {
		const landed = createLandedChanges<Doc>();
		landed.add(doc("The plan is fine"), doc("The plan is great"), true);
		expect(texts(landed.undo(doc("The plan is superb")))).toEqual([
			"The plan is superb",
		]);
	});
});

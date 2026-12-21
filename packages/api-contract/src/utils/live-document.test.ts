import { describe, expect, it } from "vite-plus/test";
import { alignLiveBlocks } from "./live-document-blocks";
import type { LiveNode, LiveOp } from "./live-document-types";
import { applyLiveOp, seedLiveDocument } from "./live-document";

const p = (text: string): LiveNode => ({
	type: "paragraph",
	content: [{ type: "text", text }],
});
const text = (node: LiveNode | null | undefined) =>
	(node?.content ?? []).map((part) => part.text).join("");

function room() {
	return seedLiveDocument({
		revision: 3,
		revisionId: "00000000-0000-4000-8000-000000000003",
		nodes: [p("The quick brown fox"), p("Second block")],
		ids: ["a", "b"],
	});
}
const put = (
	opId: string,
	blockId: string,
	base: number | null,
	from: LiveNode | undefined,
	node: LiveNode,
	after: string | null = null,
): LiveOp => ({
	opId,
	kind: "put",
	blockId,
	after,
	base,
	...(from ? { from } : {}),
	node,
});

describe("live document ops", () => {
	it("preserves formatting when merging edits to different words", () => {
		const doc = room();
		applyLiveOp(
			doc,
			put("o1", "a", 1, p("The quick brown fox"), p("The slow brown fox")),
			"ada",
			1,
		);
		const { result } = applyLiveOp(
			doc,
			put("o2", "a", 1, p("The quick brown fox"), {
				type: "paragraph",
				content: [
					{ type: "text", text: "The quick brown " },
					{ type: "text", text: "cat", marks: [{ type: "bold" }] },
				],
			}),
			"grace",
			2,
		);
		expect(result.status).toBe("merged");
		expect(text(doc.blocks[0]!.node)).toBe("The slow brown cat");
		expect(doc.blocks[0]!.node.content!.at(-1)).toMatchObject({
			text: "cat",
			marks: [{ type: "bold" }],
		});
		expect(doc.recoveries).toEqual([]);
	});

	it("keeps one version where both changed the same word, and a restore publishes the other as a new version", () => {
		const doc = room();
		applyLiveOp(
			doc,
			put("o1", "a", 1, p("The quick brown fox"), p("The quick red fox")),
			"ada",
			1,
		);
		const { result } = applyLiveOp(
			doc,
			put("o2", "a", 1, p("The quick brown fox"), p("The quick green fox")),
			"grace",
			2,
		);
		expect(result.status).toBe("conflict");
		expect(text(result.block?.node)).toBe("The quick red fox");
		expect(doc.recoveries).toMatchObject([
			{ id: "o2", blockId: "a", author: "grace" },
		]);
		expect(text(doc.recoveries[0]!.node)).toBe("The quick green fox");
		const version = doc.blocks[0]!.version;
		const restored = applyLiveOp(
			doc,
			{
				...put("o3", "a", version, undefined, p("The quick green fox")),
				resolves: "o2",
			} as LiveOp,
			"grace",
			3,
		);
		expect(restored.result.status).toBe("applied");
		expect(restored.result.block!.version).toBeGreaterThan(version);
		expect(text(doc.blocks[0]!.node)).toBe("The quick green fox");
		expect(doc.recoveries).toEqual([]);
	});

	it("lets a deletion stand over a stale edit, and an edit stand over a stale deletion, keeping the other", () => {
		const doc = room();
		applyLiveOp(
			doc,
			{ opId: "d1", kind: "delete", blockId: "b", base: 1 },
			"ada",
			1,
		);
		const edit = applyLiveOp(
			doc,
			put("e1", "b", 1, p("Second block"), p("Second block!")),
			"grace",
			2,
		);
		expect(edit.result).toMatchObject({ status: "conflict", block: null });
		expect(doc.blocks.map((block) => block.id)).toEqual(["a"]);

		applyLiveOp(
			doc,
			put(
				"e2",
				"a",
				1,
				p("The quick brown fox"),
				p("The quick brown fox jumps"),
			),
			"ada",
			3,
		);
		const removal = applyLiveOp(
			doc,
			{ opId: "d2", kind: "delete", blockId: "a", base: 1 },
			"grace",
			4,
		);
		expect(removal.result.status).toBe("conflict");
		expect(text(doc.blocks[0]!.node)).toBe("The quick brown fox jumps");
		expect(doc.recoveries).toMatchObject([
			{ id: "e1", blockId: "b", node: p("Second block!") },
			{ id: "d2", blockId: "a", node: null },
		]);
	});

	it("applies an op sent twice only once", () => {
		const doc = room();
		const op = put("n1", "c", null, undefined, p("New"), "a");
		const first = applyLiveOp(doc, op, "ada", 1);
		const again = applyLiveOp(doc, op, "ada", 2);
		expect(first.changes).toHaveLength(1);
		expect(again.result.status).toBe("duplicate");
		expect(again.changes).toEqual([]);
		expect(doc.blocks.map((block) => block.id)).toEqual(["a", "c", "b"]);
	});
});

describe("alignLiveBlocks", () => {
	const known = [
		{ id: "a", node: p("one") },
		{ id: "b", node: p("two") },
		{ id: "c", node: p("three") },
	];
	const fresh = () => "new";

	it("keeps existing ids when splitting, removing or prepending a block", () => {
		expect(
			alignLiveBlocks(known, [p("one"), p("tw"), p("o"), p("three")], fresh),
		).toEqual(["a", "b", "new", "c"]);
		expect(alignLiveBlocks(known, [p("one"), p("three")], fresh)).toEqual([
			"a",
			"c",
		]);
		expect(
			alignLiveBlocks(
				known,
				[p("zero"), p("one"), p("two"), p("three")],
				fresh,
			),
		).toEqual(["new", "a", "b", "c"]);
	});
});

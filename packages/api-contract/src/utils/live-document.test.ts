import { describe, expect, it } from "vite-plus/test";
import { alignLiveBlocks } from "./live-document-blocks";
import type { LiveNode, LiveOp } from "./live-document-types";
import { applyLiveOp, seedLiveDocument } from "./live-document";

const p = (text: string, marks?: LiveNode["marks"]): LiveNode => ({
	type: "paragraph",
	content: [{ type: "text", text, ...(marks ? { marks } : {}) }],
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
	it("keeps both people's changes to separate blocks and to different words of one paragraph", () => {
		const doc = room();
		applyLiveOp(
			doc,
			put("o1", "b", 1, p("Second block"), p("Second block, edited")),
			"ada",
			1,
		);
		applyLiveOp(
			doc,
			put("o2", "a", 1, p("The quick brown fox"), p("The slow brown fox")),
			"ada",
			2,
		);
		// Grace changed another word of the first block from the version before Ada's edit.
		const { result } = applyLiveOp(
			doc,
			put("o3", "a", 1, p("The quick brown fox"), {
				type: "paragraph",
				content: [
					{ type: "text", text: "The quick brown " },
					{ type: "text", text: "cat", marks: [{ type: "bold" }] },
				],
			}),
			"grace",
			3,
		);
		expect(result.status).toBe("merged");
		expect(doc.blocks.map((block) => text(block.node))).toEqual([
			"The slow brown cat",
			"Second block, edited",
		]);
		// Formatting of the changed word travels with it.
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
		expect(doc.recoveries.map((r) => [r.id, r.node === null])).toEqual([
			["e1", false],
			["d2", true],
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
	let next = 0;
	const fresh = () => `n${next++}`;

	it("keeps ids through typing, splitting a block and removing one", () => {
		expect(
			alignLiveBlocks(known, [p("one"), p("two!"), p("three")], fresh),
		).toEqual(["a", "b", "c"]);
		expect(
			alignLiveBlocks(known, [p("one"), p("tw"), p("o"), p("three")], fresh),
		).toEqual(["a", "b", "n0", "c"]);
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
		).toEqual(["n1", "a", "b", "c"]);
	});
});

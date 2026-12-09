import { expect, it } from "vite-plus/test";
import {
	readThemeArtifactDiff,
	readThemeArtifactLog,
	unifiedDiff,
} from "./artifact-source-history";

const h = (n: number) => n.toString(16).padStart(40, "0");

function fakeArtifacts() {
	const blobs: Record<string, string> = {
		[h(10)]: "a\nb\nc\n",
		[h(11)]: "a\nB\nc\n",
		[h(12)]: "new\n",
	};
	const trees: Record<
		string,
		{ name: string; hash: string; type: string; mode: string }[]
	> = {
		[h(1)]: [{ name: "src", hash: h(2), type: "tree", mode: "40000" }],
		[h(2)]: [{ name: "styles", hash: h(5), type: "tree", mode: "40000" }],
		[h(5)]: [{ name: "a.css", hash: h(10), type: "blob", mode: "100644" }],
		[h(3)]: [{ name: "src", hash: h(4), type: "tree", mode: "40000" }],
		[h(4)]: [{ name: "styles", hash: h(6), type: "tree", mode: "40000" }],
		[h(6)]: [
			{ name: "a.css", hash: h(11), type: "blob", mode: "100644" },
			{ name: "b.css", hash: h(12), type: "blob", mode: "100644" },
		],
	};
	const commits: Record<string, string> = { [h(100)]: h(1), [h(101)]: h(3) };
	const repo = {
		readCommit: async (c: string) => ({ hash: c, treeHash: commits[c] }),
		readTree: async (t: string) => trees[t],
		readBlob: async (b: string) => new Blob([blobs[b]!]),
		log: async () => [
			{
				hash: h(101),
				message: "second",
				author: { name: "A", email: "a@x" },
				parents: [h(100)],
				authoredAt: 0,
			},
		],
		[Symbol.dispose]() {},
	};
	return { get: async () => repo } as never;
}

it("renders a unified diff with context", () => {
	expect(unifiedDiff("x", "a\nb\nc\n", "a\nB\nc\n")).toBe(
		"--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c",
	);
});

it("lists changed files and patches between two commits", async () => {
	const out = await readThemeArtifactDiff({
		orgSlug: "o",
		templateSlug: "tedix",
		artifacts: fakeArtifacts(),
		from: h(100),
		to: h(101),
	});
	expect(out.files.map((f) => [f.path, f.status])).toEqual([
		["src/styles/a.css", "modified"],
		["src/styles/b.css", "added"],
	]);
	expect(out.files[0]!.patch).toContain("+B");
});

it("lists log entries with ISO times", async () => {
	const out = await readThemeArtifactLog({
		orgSlug: "o",
		artifacts: fakeArtifacts(),
	});
	expect(out.commits[0]).toMatchObject({
		sourceCommit: h(101),
		author: "A",
		authoredAt: "1970-01-01T00:00:00.000Z",
	});
});

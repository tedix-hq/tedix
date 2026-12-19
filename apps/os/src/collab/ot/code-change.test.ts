// @vitest-environment node
// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import { deserialize, serialize } from "capnweb";
import { describe, expect, it } from "vite-plus/test";
import {
	applyCodeChange,
	type CodeChange,
	type CodeContent,
	composeCodeChange,
	diffFiles,
	type FileChange,
	transformCodeChange,
} from "./code-change";
import {
	validateCodeChangeContent,
	validateCodeChangeSchema,
} from "./code-change-validation";
import type { TextChange } from "./text-change";

// The fuzz harnesses deliberately build TextChanges by hand: sections tile the whole original
// text, a bare number retains, and [deletedLen, ...insertedLines] replaces.

// mulberry32: tiny deterministic PRNG so failures reproduce.
function makeRng(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function randomInt(rng: () => number, max: number): number {
	return Math.floor(rng() * max);
}

function pick<T>(rng: () => number, items: readonly T[]): T {
	return items[randomInt(rng, items.length)]!;
}

// Deliberately astral- and separator-heavy: surrogate pairs (😀, 🧠), an emoji-with-modifier
// (two code points, four UTF-16 units), combining text, and every line-separator exotic the
// codebase promises to round-trip (bare \r, U+2028, U+2029, NUL).
const ALPHABET = [
	"a",
	"b",
	"x",
	" ",
	"é",
	"😀",
	"🧠",
	"👍🏽",
	"\n",
	"\n",
	"\r",
	"\r\n",
	"\u2028",
	"\u2029",
	"\0",
];

function randomText(rng: () => number, maxPieces: number): string {
	let out = "";
	for (let i = 0, n = randomInt(rng, maxPieces + 1); i < n; i++) {
		out += pick(rng, ALPHABET);
	}
	return out;
}

// All positions in `text` that don't split a surrogate pair.
function codePointBoundaries(text: string): number[] {
	const out = [0];
	let offset = 0;
	for (const point of text) {
		offset += point.length;
		out.push(offset);
	}
	return out;
}

// Builds the compact-JSON TextChange for a sorted list of non-overlapping replacements.
function makeEdit(
	baseLength: number,
	specs: { from: number; to: number; insert: string }[],
): TextChange {
	const change: TextChange = [];
	let pos = 0;
	for (const { from, to, insert } of specs) {
		if (from > pos) change.push(from - pos);
		change.push(
			insert === "" ? [to - from] : [to - from, ...insert.split("\n")],
		);
		pos = to;
	}
	if (pos < baseLength) change.push(baseLength - pos);
	return change;
}

// A random valid edit against `base`: a few non-overlapping replacements on code-point
// boundaries, each possibly a pure insert, deletion, or replacement.
function randomEdit(rng: () => number, base: string): TextChange {
	const bounds = codePointBoundaries(base);
	const specs: { from: number; to: number; insert: string }[] = [];
	let i = 0;
	while (i < bounds.length) {
		if (rng() < 0.4) {
			const from = bounds[i]!;
			const j = Math.min(bounds.length - 1, i + randomInt(rng, 4));
			const to = bounds[j]!;
			const insert = rng() < 0.8 ? randomText(rng, 4) : "";
			if (from !== to || insert !== "") specs.push({ from, to, insert });
			i = j + 1;
		} else {
			i++;
		}
	}
	return makeEdit(base.length, specs);
}

function randomContent(rng: () => number): CodeContent {
	const out: CodeContent = new Map();
	for (let j = 0, m = randomInt(rng, 4); j < m; j++) {
		out.set(`f${j}.txt`, randomText(rng, 12));
	}
	return out;
}

// A random valid change against `content`: mixes edits, sets (of existing and new files), and
// removes (of existing and absent files).
function randomCodeChange(rng: () => number, base: CodeContent): CodeChange {
	const files = new Map<string, FileChange>();
	for (const [path, text] of base) {
		const r = rng();
		if (r < 0.35) continue;
		else if (r < 0.65) files.set(path, { edit: randomEdit(rng, text) });
		else if (r < 0.85) files.set(path, { set: randomText(rng, 8) });
		else files.set(path, { remove: true });
	}
	if (rng() < 0.3) {
		files.set(`new${randomInt(rng, 2)}.txt`, { set: randomText(rng, 8) });
	}
	if (rng() < 0.1) files.set("ghost.txt", { remove: true });
	return [...files];
}

function content(files: Record<string, string>): CodeContent {
	return new Map(Object.entries(files));
}

// The clients apply edits stepwise; the room can compose them into one change.
function expectConvergence(base: CodeContent, a: CodeChange, b: CodeChange) {
	const rebased = transformCodeChange(a, b);
	const viaA = applyCodeChange(applyCodeChange(base, a), rebased.b);
	const viaB = applyCodeChange(applyCodeChange(base, b), rebased.a);
	expect(viaB).toEqual(viaA);
	expect(applyCodeChange(base, composeCodeChange(a, rebased.b))).toEqual(viaA);
	expect(applyCodeChange(base, composeCodeChange(b, rebased.a))).toEqual(viaB);
}

describe("transformCodeChange convergence", () => {
	it("converges for concurrent edits to the same file", () => {
		const rng = makeRng(7);
		for (let i = 0; i < 5_000; i++) {
			const text = randomText(rng, 20);
			const edit = (): CodeChange => [
				["f.txt", { edit: randomEdit(rng, text) }],
			];
			expectConvergence(content({ "f.txt": text }), edit(), edit());
		}
	});

	it("converges for mixed concurrent changes (edit/set/remove across files)", () => {
		const rng = makeRng(2);
		for (let i = 0; i < 1500; i++) {
			const c = randomContent(rng);
			expectConvergence(c, randomCodeChange(rng, c), randomCodeChange(rng, c));
		}
	});
});

describe("diffFiles", () => {
	it("produces valid, boundary-clean changes whose application reproduces the target", () => {
		const rng = makeRng(4);
		for (let i = 0; i < 1200; i++) {
			const before = randomContent(rng);
			// Derive `after` by mutating: changed, removed, added, and untouched files.
			const after: CodeContent = new Map();
			for (const [path, text] of before) {
				const r = rng();
				if (r < 0.25) continue; // removed
				else if (r < 0.5) after.set(path, text); // untouched
				else after.set(path, randomText(rng, 12)); // replaced
			}
			if (rng() < 0.4) after.set("added.txt", randomText(rng, 8));

			const change = diffFiles(before, after);
			validateCodeChangeSchema(change);
			// Content validation proves every edit boundary lands on a code-point boundary and no
			// insert carries a lone surrogate, even over astral-heavy content.
			validateCodeChangeContent(change, before);
			expect(applyCodeChange(before, change)).toEqual(after);
		}
	});

	it("edits adjacent emoji without splitting pairs or normalizing separators", () => {
		const suffix = "a\r\nb\rc\u2028d\u2029e\0f\nno trailing newline";
		const before = content({ "f.txt": `😀😀😀${suffix}` });
		const after = content({ "f.txt": `😀🧠😀${suffix}\ry` });
		const change = diffFiles(before, after);
		validateCodeChangeContent(change, before);
		expect(change[0]?.[1]).toHaveProperty("edit");
		expect(applyCodeChange(before, change)).toEqual(after);
	});
});

describe("validateCodeChangeSchema", () => {
	// Wire-shape rejection -- a change that isn't an array of [string, FileChange] pairs, a
	// FileChange variant of the wrong type -- is the transport decoder's job. These cases cover only
	// what a well-typed CodeChange can still get wrong.
	it("rejects malformed entries", () => {
		expect(() => validateCodeChangeSchema([["", { remove: true }]])).toThrow(
			/path is empty/,
		);
		expect(() =>
			validateCodeChangeSchema([
				["f", { remove: true }],
				["f", { set: "x" }],
			]),
		).toThrow(/duplicate/);
	});
});

describe("file names colliding with Object.prototype members", () => {
	const NAMES = [
		"__proto__",
		"constructor",
		"toString",
		"hasOwnProperty",
		"toJSON",
	];

	it("round-trips them through diffFiles, apply, JSON, and Cap'n Web", () => {
		const before: CodeContent = new Map();
		const after: CodeContent = new Map(
			NAMES.map((name, i) => [name, `v${i}`] as const),
		);

		const change = diffFiles(before, after);
		validateCodeChangeSchema(change);
		expect(change.map(([path]) => path)).toEqual([...NAMES].sort());
		const stored = JSON.parse(JSON.stringify(change)) as CodeChange;
		const received = deserialize(serialize(stored)) as CodeChange;
		expect(applyCodeChange(before, received)).toEqual(after);
	});
});

describe("validateCodeChangeContent", () => {
	const CONTENT = content({ "f.txt": "😀x" });

	it("rejects edits of absent files and wrong-length bases", () => {
		expect(() =>
			validateCodeChangeContent([["g.txt", { edit: [3] }]], CONTENT),
		).toThrow(/absent file/);
		expect(() =>
			validateCodeChangeContent([["f.txt", { edit: [7] }]], CONTENT),
		).toThrow(/length mismatch/);
	});
});

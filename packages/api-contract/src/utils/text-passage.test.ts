import { expect, test } from "vite-plus/test";
import { findPassage, passageAt } from "./text-passage";

const TEXT = [
	"Harbour plan",
	"The east quay opens in May. The crane moves to the west quay before that.",
	"Budget",
	"We expect costs of 40,000 euros for the crane and 12,000 euros for the lights.",
	"Risks",
	"The crane moves late if the ground is too soft.",
].join("\n");
const on = (words: string, nth = 0) => {
	let at = -1;
	for (let i = 0; i <= nth; i++) at = TEXT.indexOf(words, at + 1);
	return passageAt(TEXT, at, at + words.length);
};
const found = (text: string, passage: ReturnType<typeof on>) => {
	const range = findPassage(text, passage);
	return range && text.slice(range.from, range.to);
};

test("a comment stays with its own passage through edits, moves and deletion", () => {
	const costs = on("costs of 40,000 euros");
	// Text before it, and a whole section moved above it.
	expect(found(`New first line\n${TEXT}`, costs)).toBe(costs.text);
	const lines = TEXT.split("\n");
	const moved = [...lines.slice(2, 4), ...lines.slice(0, 2), ...lines.slice(4)];
	expect(found(moved.join("\n"), costs)).toBe(costs.text);
	// Edited inside, and together with its neighbours.
	expect(found(TEXT.replace("40,000", "45,500"), costs)).toBe(
		"costs of 45,500 euros",
	);
	expect(
		found(
			TEXT.replace(
				"We expect costs of 40,000 euros for the",
				"We now plan costs of about 45,500 euros for one",
			),
			costs,
		),
	).toBe("costs of about 45,500 euros");
	// The same words twice: the second stays the second.
	const second = on("The crane moves", 1);
	const range = findPassage(`Intro\n${TEXT}`, second)!;
	expect(range.from).toBe(second.start + "Intro\n".length);
	// Deleted: another place with a common word is not it.
	expect(found(TEXT.replace(" of 40,000 euros", ""), on("40,000"))).toBeNull();
	expect(found(lines.toSpliced(3, 1).join("\n"), costs)).toBeNull();
	expect(found("", costs)).toBeNull();
	// Only the last one is left once the first is deleted.
	const first = on("The crane moves");
	expect(
		found(
			TEXT.replace(" The crane moves to the west quay before that.", ""),
			first,
		),
	).toBeNull();
});

test("an edited passage is found where it moved, and a similar one is not it", () => {
	const clause = (what: string, days: number) =>
		`The supplier delivers the ${what} within ${days} days and tells the office by letter when it is late.`;
	const lines = [
		"Contract",
		"Lights",
		clause("lights", 10),
		"Crane",
		clause("crane and its two spare motors", 30),
		"Signed",
	];
	const text = lines.join("\n");
	const start = text.indexOf(lines[4]!);
	const crane = passageAt(text, start, start + lines[4]!.length);
	const edited = lines[4]!.replace("30 days", "30 working days");
	const moved = ["Contract", "Crane", edited, "Lights", lines[2]!, "Signed 1"];
	expect(
		found(`${"Other text. ".repeat(200)}\n${moved.join("\n")}`, crane),
	).toBe(edited);
	expect(
		found(["Agreement", "Lights", lines[2]!, "Signed 1"].join("\n"), crane),
	).toBeNull();
});

import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { markdownDocument } from "@tedix/api-contract/utils/os-document";
import { documentSchema } from "@tedix/document-model/schema";
import { expect, it } from "vite-plus/test";
import { describeVersionChanges } from "./version-changes";

type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;

function sheet(header: string, otherValue: string): Sheet {
	const tab = (id: string, label: string, value: string) => ({
		id,
		name: id,
		columns: [{ id: "a", label, width: 120 }],
		rows: [[{ input: value, value }]],
		frozenRows: 0,
		frozenColumns: 0,
	});
	return {
		kind: "sheet",
		columns: [header],
		rows: [["1"]],
		workbook: {
			activeSheetId: "main",
			sheets: [tab("main", header, "1"), tab("other", "Note", otherValue)],
		},
	} as Sheet;
}

// Restoring must not be described as a no-op when only these parts differ.
it("reports a renamed column header", () => {
	expect(
		describeVersionChanges(sheet("Total", "x"), sheet("Amount", "x")),
	).toMatchObject({
		kind: "sheet",
		changes: [{ kind: "column", before: "Total", after: "Amount" }],
	});
});

it("reports a change on a sheet that is not active", () => {
	expect(
		describeVersionChanges(sheet("Total", "x"), sheet("Total", "y")),
	).toMatchObject({
		kind: "sheet",
		changes: [{ tab: "other", cell: "A1", before: "x", after: "y" }],
	});
});

it("reports a formula change on the active sheet", () => {
	const current = sheet("Total", "x");
	const earlier = sheet("Total", "x");
	earlier.workbook.sheets[0]!.rows[0]![0] = { input: "=1", value: "1" };
	expect(describeVersionChanges(current, earlier)).toMatchObject({
		kind: "sheet",
		changes: [{ tab: "main", cell: "A1", before: "1", after: "=1" }],
	});
});

function deck(x: number) {
	return {
		kind: "presentation",
		slides: [{ title: "Plan", bullets: [] }],
		deck: {
			width: 1_200,
			height: 675,
			activeSlideId: "s1",
			slides: [
				{
					id: "s1",
					name: "Plan",
					layout: "blank",
					background: "#ffffff",
					elements: [
						{ id: "t", type: "title", x, y: 40, width: 600, height: 80 },
					],
				},
			],
		},
	} as unknown as OsOutputContent;
}

it("reports a slide whose element only moved on the canvas", () => {
	expect(describeVersionChanges(deck(40), deck(80))).toEqual({
		kind: "summary",
		sentences: ["1 slide differs."],
	});
	expect(describeVersionChanges(deck(40), deck(40))).toEqual({ kind: "none" });
});

// The first save from an imported body spells out every default the import left
// out. None of that is a change a person made.
it("marks only the edited block after a first save of imported Markdown", () => {
	const document = (markdown: string) =>
		({
			kind: "document",
			richText: markdownDocument(markdown),
		}) as Extract<OsOutputContent, { kind: "document" }>;
	const body = (third: string) =>
		`# Plan\n\nWe open on 3 March.\n\n${third}\n\n- [ ] [site](https://a.example)\n\n1. one\n\n| a |\n|---|\n| b |`;
	const saved = document(body("Bread at 8."));
	saved.richText = documentSchema().nodeFromJSON(saved.richText).toJSON();
	const changes = describeVersionChanges(saved, document(body("Bread at 7.")));
	expect(
		changes.kind === "document" && changes.parts.map((part) => part.current),
	).toEqual([["Bread at 8."]]);
});

it("highlights a table amount without including the editor's trailing blank paragraph in the restore", () => {
	const document = (amount: string) =>
		({
			kind: "document",
			blocks: [],
			richText: markdownDocument(
				`Schedule A: fees\n\n| Service | Amount |\n|---|---|\n| Monthly service | €900 |\n| Setup fee | €${amount} |\n| Delivery | Included |`,
			),
		}) satisfies OsOutputContent;
	const current = document("1,850");
	current.richText.content.push({ type: "paragraph" });
	const earlier = document("1,250");
	const changes = describeVersionChanges(current, earlier);
	expect(changes.kind).toBe("document");
	if (changes.kind !== "document") return;
	expect(changes.parts).toHaveLength(1);
	const [part] = changes.parts;
	expect(
		part?.inline?.original.map(({ from, to }) =>
			part.current[0]?.slice(from, to),
		),
	).toEqual(["€1,850"]);
	expect(
		part?.inline?.modified.map(({ from, to }) =>
			part.earlier[0]?.slice(from, to),
		),
	).toEqual(["€1,250"]);
	expect(part?.patch.ops).toEqual([
		{
			op: "splice",
			path: ["richText", "content"],
			hunks: [{ at: 1, remove: 1, insert: [earlier.richText.content[1]] }],
		},
	]);
});

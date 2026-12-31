import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { normalizeOsOutputInput } from "@tedix/api-contract/utils/os-output-input";
import { describe, expect, it } from "vite-plus/test";
import { documentSchema } from "./schema";
import {
	suggestionChanges,
	textAsSuggestedBy,
	withTextSuggested,
	withThoseDecided,
} from "./saved";
import { suggestionsIn } from "./suggestions";

type SavedDocument = Extract<OsOutputContent, { kind: "document" }>;
const file = (markdown: string) =>
	normalizeOsOutputInput(markdown) as SavedDocument;
const text = (content: SavedDocument) =>
	documentSchema().nodeFromJSON(content.richText).toJSON();
const AGENT = { by: "chat", name: "Tedi", at: "2026-01-01T10:00:00Z" };
const ANA = { by: "ana", name: "Ana", at: "2026-01-01T09:00:00Z" };
const PLAN = "# The plan\n\nWe start in May.\n\n- first\n- second\n\nThe end.";

describe("a text an agent wants, as suggestions in the saved document", () => {
	it.each([
		["other words", PLAN.replace("in May", "in early June")],
		["a new paragraph", PLAN.replace("- first", "It takes a week.\n\n- first")],
		["a paragraph gone", PLAN.replace("We start in May.\n\n", "")],
		["a new item", PLAN.replace("- second", "- second\n- third")],
		["an item gone", PLAN.replace("- first\n", "")],
		["more at the end", `${PLAN}\n\n## Costs\n\nNothing yet.`],
		["a table added", `${PLAN}\n\n| a | b |\n| - | - |\n| 1 | 2 |`],
		["bold words", PLAN.replace("May", "**May**")],
		["a smaller heading", PLAN.replace("# The", "## The")],
		["everything new", "# Another\n\nA whole other text."],
	])("%s", (_name, wanted) => {
		const before = file(PLAN);
		const after = file(wanted);
		const suggested = withTextSuggested(before, after, AGENT)!;
		expect(suggested).toEqual({ ...before, suggested: suggested.suggested });
		expect(text(textAsSuggestedBy(suggested, AGENT.by))).toEqual(text(after));
		const accepted = withThoseDecided(suggested, AGENT.by, true)!;
		expect(text(accepted)).toEqual(text(after));
		expect(accepted.suggested).toBeNull();
		expect(text(withThoseDecided(suggested, AGENT.by, false)!)).toEqual(
			text(before),
		);
	});

	it("goes on from what it suggested before and leaves what others suggest", () => {
		const before = withTextSuggested(
			file(PLAN),
			file(PLAN.replace("The end.", "The very end.")),
			ANA,
		)!;
		const first = withTextSuggested(
			before,
			file(PLAN.replace("May", "June")),
			AGENT,
		)!;
		const wanted = PLAN.replace("May", "July").replace("- second", "- 2nd");
		const second = withTextSuggested(first, file(wanted), AGENT)!;
		expect(text(textAsSuggestedBy(second, AGENT.by))).toEqual(
			text(file(wanted)),
		);
		const accepted = withThoseDecided(second, AGENT.by, true)!;
		expect(text(accepted)).toEqual(text(file(wanted)));
		expect(text(textAsSuggestedBy(accepted, ANA.by))).toEqual(
			text(file(wanted.replace("The end.", "The very end."))),
		);
		expect(withThoseDecided(accepted, AGENT.by, true)).toBeNull();
	});

	it("replaces whole phrases, and only adds to a word that stays", () => {
		const before = file("The team has twelve people for five years.");
		const wanted = file("The team of us moved for five years, or more.");
		const { suggested } = withTextSuggested(before, wanted, AGENT)!;
		const parts = suggestionsIn(documentSchema().nodeFromJSON(suggested));
		expect(parts.map(({ removed, added }) => [removed, added])).toEqual([
			["has twelve people", "of us moved"],
			["", ", or more"],
		]);
	});

	it("says when suggestions cannot hold the change", () => {
		const [one, five] = ["1. first", "5. first"].map((line) => file(line));
		expect(withTextSuggested(one!, five!, AGENT)).toBeNull();
	});
});

it("tells accepted from refused when one save holds both", () => {
	const before = withTextSuggested(
		file(PLAN),
		file(PLAN.replace("in May", "in June").replace("The end.", "Done.")),
		AGENT,
	)!;
	const month = withThoseDecided(before, AGENT.by, true)!;
	const mixed = {
		...month,
		richText: {
			...month.richText,
			content: [
				...month.richText.content.slice(0, -1),
				before.richText.content.at(-1)!,
			],
		},
	};
	const changes = suggestionChanges(before, mixed, AGENT.by);
	expect(changes.accepted).toEqual([expect.stringContaining("June")]);
	expect(changes.refused).toEqual([expect.stringContaining("Done")]);
	expect(suggestionChanges(mixed, before, AGENT.by).returned).toHaveLength(2);
});

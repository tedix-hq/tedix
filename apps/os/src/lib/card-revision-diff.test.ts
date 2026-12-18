import { expect, it } from "vite-plus/test";
import {
	cardRevisionHunks,
	keepOriginalHunks,
	proposalRevisionHunks,
	keepOriginalProposalHunks,
} from "./card-revision-diff";
import type { WorkProposal } from "@tedix/api-contract/schemas/work-interactions";

it("keeps selected changes without losing unrelated edits or whitespace", () => {
	const before = "Hello Morgan,\n\nA detailed overview.\n\nBest regards, Robin";
	const after = "Hi Morgan,\n\nA short overview.\n\nThanks, Robin";
	const hunks = cardRevisionHunks(before, after);
	const changed = hunks.filter((hunk) => !hunk.unchanged);
	expect(keepOriginalHunks(hunks, [])).toBe(after);
	expect(
		keepOriginalHunks(
			hunks,
			changed.map((hunk) => hunk.index),
		),
	).toBe(before);
	expect(keepOriginalHunks(hunks, [changed[0]!.index])).toBe(
		"Hello Morgan,\n\nA short overview.\n\nThanks, Robin",
	);
});

it("does not match ambiguous plan identities or resurrect removed Work", () => {
	const item = { title: "Original", sourceIntentId: "duplicate" };
	const before: WorkProposal = { key: "plan", item, children: [item] };
	const after: WorkProposal = {
		key: "plan",
		item: { ...item, title: "Revised" },
		children: [],
	};
	expect(
		proposalRevisionHunks(before, after).every((hunk) => !hunk.canKeep),
	).toBe(true);
	expect(keepOriginalProposalHunks(before, after, [0, 1])).toEqual(after);
});

it("clears an absent original description only when keeping its own hunk", () => {
	// The stored original can lack a title even though new proposals require one.
	const original = { sourceIntentId: "item" } as WorkProposal["item"];
	const before: WorkProposal = { key: "plan", item: original, children: [] };
	const after: WorkProposal = {
		...before,
		item: { ...original, title: "Revised", description: "New details" },
	};
	const [title, description] = proposalRevisionHunks(before, after);

	expect(keepOriginalProposalHunks(before, after, [title!.index])).toEqual(
		after,
	);
	expect(
		keepOriginalProposalHunks(before, after, [description!.index]).item,
	).toEqual({ sourceIntentId: "item", title: "Revised" });
});

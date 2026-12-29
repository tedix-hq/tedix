import { expect, it } from "vite-plus/test";
import { skillVersionRows } from "./skill-versions";

it("shows the current text and saved versions even when no version ran", () => {
	const first = {
		revision: 1,
		revisionReasoning: null,
		savedAt: null,
		hasWorkflow: false,
	};
	const second = {
		...first,
		revision: 2,
		revisionReasoning: "Edited instructions.",
	};
	const rows = skillVersionRows({
		current: {
			revision: 3,
			revisionReasoning: "Imported instructions.",
			updatedAt: null,
		},
		revisions: [],
		savedVersions: [first, second],
		drafts: [],
	});
	expect(
		rows.map(({ revision, current, saved, message }) => ({
			revision,
			current,
			saved: saved?.revision,
			message,
		})),
	).toEqual([
		{
			revision: 3,
			current: true,
			saved: undefined,
			message: "Imported instructions.",
		},
		{ revision: 2, current: false, saved: 2, message: "Edited instructions." },
		{ revision: 1, current: false, saved: 1, message: null },
	]);
});

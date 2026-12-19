import { expect, it, vi } from "vite-plus/test";
import { copyRepairFeedback } from "./decision-card-prompt";

vi.mock(
	"@tedix/api-contract/assets/decision-card-copy.v2.json",
	async (importOriginal) => {
		const { default: spec } =
			await importOriginal<
				typeof import("@tedix/api-contract/assets/decision-card-copy.v2.json")
			>();
		return {
			default: { ...spec, bannedWords: ["tool.name", "C++"] },
		};
	},
);

it("lists only literal banned terms in repair feedback", () => {
	const feedback = (body: string) =>
		JSON.parse(copyRepairFeedback({ body }, ["banned_words"])).bannedTerms;

	expect(feedback("Try toolXname and C.")).toEqual([]);
	expect(feedback("Try Tool.Name and C++.")).toEqual(["tool.name", "C++"]);
});

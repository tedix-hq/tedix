import { expect, it } from "vite-plus/test";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import {
	readToday,
	TODAY_COLUMNS,
	todayProjectLabel,
	todayProgress,
	todayShortcut,
} from "./today-digest";
import { workHomeSearch } from "./work-home-search";
const project = "11111111-1111-4111-8111-111111111111";
it("keeps project labels short and receipt identifiers out of progress copy", () => {
	expect(todayProjectLabel("  Customer support and success ")).toBe(
		"Customer support and",
	);
	expect(todayProgress(`Published ${project}.`)).toBe("Published record.");
});
it("reads one saved edition and its receipts while rejecting external links", () => {
	const digest = readToday(
		canonicalizeOutputContent({
			kind: "document",
			blocks: [
				{ type: "paragraph", text: "Help the team." },
				{ type: "paragraph", text: "Updated today." },
				{ type: "paragraph", text: "6 projects quiet" },
				{
					type: "table",
					headers: TODAY_COLUMNS,
					rows: [
						[
							"Website",
							"Make it useful.",
							"1 task finished.",
							"Nothing running now.",
							"2",
							"/work/projects/example",
							"/work?tab=in-progress",
							"/work?tab=needs-you&type=decisions",
						],
						[
							"Unsafe",
							"",
							"",
							"",
							"0",
							"//elsewhere.example",
							"/work",
							"/work",
						],
					],
				},
				{
					type: "table",
					headers: ["Project", "Receipt", "Summary", "Source", "Time"],
					rows: [
						[
							project,
							"doc",
							`Plan ${project} updated.`,
							"/outputs/doc",
							"2026-10-18T09:00:00.000Z",
						],
					],
				},
			],
		}),
	);
	expect(digest?.rows).toHaveLength(1);
	expect(digest?.receipts[0]).toMatchObject({
		sentence: "Plan record updated.",
		projectId: project,
		source: "/outputs/doc",
		done: true,
	});
	expect(digest?.quiet).toBe("6 projects quiet");
});
it("keeps the tab and project scope on the Work entry and drops anything else", () => {
	expect(
		workHomeSearch({ tab: "needs-you", project, day: "2026-10-18" }),
	).toEqual({ tab: "needs-you", project });
	expect(workHomeSearch({ view: "deck", project: "foreign" })).toEqual({});
});
it("jumps to Today without taking t from text editing or modified shortcuts", () => {
	expect(todayShortcut(new KeyboardEvent("keydown", { key: "t" }))).toBe(true);
	expect(
		todayShortcut(new KeyboardEvent("keydown", { key: "t", ctrlKey: true })),
	).toBe(false);
	const input = document.body.appendChild(document.createElement("input"));
	let typed: boolean | undefined;
	input.addEventListener("keydown", (event) => {
		typed = todayShortcut(event);
	});
	input.dispatchEvent(new KeyboardEvent("keydown", { key: "t" }));
	input.remove();
	expect(typed).toBe(false);
});

import { expect, it } from "vite-plus/test";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { readToday, TODAY_COLUMNS } from "./today-digest";

it("drops a saved edition row whose link leaves the app", () => {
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
			],
		}),
	);
	expect(digest?.rows.map((row) => row[0])).toEqual(["Website"]);
});

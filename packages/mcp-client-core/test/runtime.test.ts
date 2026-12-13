import { describe, expect, it } from "vite-plus/test";
import { extractCredentialBoundCallables } from "../src/runtime-credential-bound";

describe("extractCredentialBoundCallables", () => {
	it("returns only callables authorized for the resolved credential", () => {
		expect(
			extractCredentialBoundCallables({
				results: [
					{
						callable: "work.review_work_item_evidence",
						authorized: false,
						missingScopes: ["mcp:work.admin"],
					},
					{ callable: "work.complete_work_item", authorized: true },
				],
			}),
		).toEqual(["work.complete_work_item"]);
	});
});

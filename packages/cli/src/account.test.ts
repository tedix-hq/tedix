import { describe, expect, test } from "bun:test";
import { listAvailableWorkspaces } from "./account";

const discovered = [
	{
		callable: "acme_unified.list_all_mine",
		tool: "list_all_mine",
		authorized: true,
		schemaFreshness: { sourceRef: "organizations/listAllMine" },
	},
];
// Search answers the way the gateway does today: `{ results: [...] }`.
function client(value: unknown, discovery: unknown = { results: discovered }) {
	const sources: string[] = [];
	return {
		client: {
			runCode: async (source: string) => {
				sources.push(source);
				return {
					result: source.includes("discover.search") ? discovery : value,
				};
			},
		},
		sources,
	};
}

describe("listAvailableWorkspaces", () => {
	test("rejects unauthorized, mismatched, and invalid callable discovery before dispatch", async () => {
		for (const discovery of [
			[],
			[{ ...discovered[0], authorized: false }],
			[
				{
					...discovered[0],
					schemaFreshness: { sourceRef: "other/listAllMine" },
				},
			],
			[{ ...discovered[0], callable: "x.list_all_mine();throw new Error()" }],
		]) {
			const fake = client([], { results: discovery });
			await expect(
				listAvailableWorkspaces({ client: fake.client }),
			).rejects.toThrow("authorized organization list");
			expect(fake.sources).toHaveLength(1);
		}
	});
});

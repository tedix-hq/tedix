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
function client(
	value: unknown,
	discovery: unknown = { results: discovered },
	definition: unknown = { authorized: true },
) {
	const sources: string[] = [];
	return {
		client: {
			runCode: async (source: string) => {
				sources.push(source);
				if (source.includes("discover.search")) return { result: discovery };
				if (source.includes("discover.describe")) return { result: definition };
				return { result: value };
			},
		},
		sources,
	};
}

describe("listAvailableWorkspaces", () => {
	test("uses the described schema to choose flat or organization-scoped inputs", async () => {
		const tool = {
			...discovered[0],
			callable: "tedix.list_all_mine",
			organization: "acme",
		};
		const flat = client(
			[],
			{ results: [tool] },
			{ authorized: true, parameters: { properties: { limit: {} } } },
		);
		await listAvailableWorkspaces({ client: flat.client });
		expect(flat.sources[2]).toContain('tedix.list_all_mine({"limit":100})');

		const platform = client(
			[],
			{ results: [tool] },
			{
				authorized: true,
				parameters: {
					additionalProperties: false,
					properties: { args: { type: "object" } },
				},
			},
		);
		await listAvailableWorkspaces({ client: platform.client });
		expect(platform.sources[1]).toContain(
			'discover.describe({"callable":"tedix.list_all_mine","organization":"acme"})',
		);
		expect(platform.sources[2]).toContain(
			'tedix.list_all_mine({"organization":"acme","args":{"limit":100}})',
		);
	});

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

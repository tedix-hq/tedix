import { describe, expect, mock, test } from "bun:test";
import { listAvailableWorkspaces } from "./account";

const tool = {
	callable: "tedix.list_all_mine",
	organization: "acme",
	tool: "list_all_mine",
	authorized: true,
	schemaFreshness: { sourceRef: "organizations/listAllMine" },
};

async function listWithSchema(parameters: unknown) {
	const requests: unknown[] = [];
	async function runCode(source: string) {
		if (source.includes("discover.search"))
			return { result: { results: [tool] } };
		const call = source.match(
			/(discover\.describe|tedix\.list_all_mine)\(([^)]*)\)/,
		);
		if (!call?.[2]) throw new Error(`Unexpected request: ${source}`);
		requests.push([call[1], JSON.parse(call[2])]);
		return {
			result:
				call[1] === "discover.describe" ? { authorized: true, parameters } : [],
		};
	}
	await listAvailableWorkspaces({ client: { runCode } });
	return requests;
}

describe("listAvailableWorkspaces", () => {
	test("uses the described schema to choose flat or organization-scoped inputs", async () => {
		const flat = await listWithSchema({ properties: { limit: {} } });
		expect(flat).toContainEqual([tool.callable, { limit: expect.any(Number) }]);

		const platform = await listWithSchema({
			additionalProperties: false,
			properties: { args: { type: "object" } },
		});
		expect(platform).toEqual([
			[
				"discover.describe",
				{ callable: tool.callable, organization: tool.organization },
			],
			[
				tool.callable,
				{
					organization: tool.organization,
					args: { limit: expect.any(Number) },
				},
			],
		]);
	});

	test("rejects unauthorized, mismatched, and invalid callable discovery before dispatch", async () => {
		for (const entry of [
			{ ...tool, authorized: false },
			{ ...tool, schemaFreshness: { sourceRef: "other/listAllMine" } },
			{ ...tool, callable: "x.list_all_mine();throw new Error()" },
		]) {
			const runCode = mock(async () => ({ result: { results: [entry] } }));
			await expect(
				listAvailableWorkspaces({ client: { runCode } }),
			).rejects.toThrow();
			expect(runCode).toHaveBeenCalledTimes(1);
		}
	});
});

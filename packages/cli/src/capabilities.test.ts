import { expect, spyOn, test } from "bun:test";
import { runCapabilitiesCommand } from "./capabilities";
import type { NativeToolContext } from "./work";

async function run(
	verb: string,
	tool: string,
	response: unknown,
	json = false,
) {
	const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
	const output: string[] = [];
	const log = spyOn(console, "log").mockImplementation((value: string) => {
		output.push(value);
	});
	const callable = `capabilities.${tool}`;
	const endpoint = `capabilities/${verb}`;
	const schemaFreshness = {
		source: "orpc",
		sourceRef: "capabilities",
		sourceHash: "fixture",
		syncedAt: "2026-12-10T12:00:00.000Z",
	};
	const descriptor = (endpoint: string) => ({
		name: `tedix__${endpoint}`,
		endpoint,
		toolRowId: `row-${endpoint}`,
		eligible: true,
		authorized: true,
		schemaFreshness,
	});
	const detail = {
		callable,
		authorized: true,
		native: descriptor(endpoint),
		schemaFreshness,
		parameters: { type: "object", properties: {} },
		outputSchema: { type: "object" },
	};
	const client = {
		getTimeoutMs: () => 10_000,
		callTool: async (name: string, input: Record<string, unknown>) => {
			calls.push({ name, input });
			switch (name) {
				case "get_info":
					return {
						nativeContext: {
							version: 1,
							surface: "mcp-gateway",
							appId: "app",
							appSlug: "tedix",
							organizationId: "22222222-2222-4222-8222-222222222222",
							actor: { authType: "apiKey" },
							nativeTransportAvailable: true,
						},
						nativeCatalog: {
							status: "usable",
							search: descriptor("catalog/search"),
							describe: descriptor("catalog/describe"),
						},
					};
				case "tedix__catalog/search":
					expect(input).toMatchObject({
						namespace: "capabilities",
						query: tool,
					});
					return { results: [detail] };
				case "tedix__catalog/describe":
					expect(input).toEqual({ callable });
					return detail;
				case `tedix__${endpoint}`:
					return response;
				default:
					throw new Error(`Unexpected tool ${name}`);
			}
		},
	} as NativeToolContext["client"];
	try {
		expect(
			await runCapabilitiesCommand({
				client,
				json,
				positionals: [verb],
				workspace: "fixture",
				mcpUrl: "https://mcp.tedix.test/mcp",
			}),
		).toBe(0);
		expect(calls.at(-1)).toEqual({ name: `tedix__${endpoint}`, input: {} });
		return output.join("\n");
	} finally {
		log.mockRestore();
	}
}

const emptyTotals = {
	capabilityCount: 0,
	mappedSkillCount: 0,
	mappedTediCount: 0,
	mappedObjectiveCount: 0,
	mappedAppCount: 0,
};

test("capabilities coverage prints linked counts and the server's organization totals", async () => {
	const report = {
		capabilities: [
			{
				capabilityId: "sales",
				name: "Sales",
				slug: "sales",
				parentId: null,
				depth: 0,
				paceLayer: "record",
				valueStream: null,
				maturityScore: null,
				linkedSkillCount: 2,
				skillLifecycleMix: {},
				skillPaceLayerMix: {},
				linkedTediCount: 1,
				linkedObjectiveCount: 3,
				linkedAppCount: 4,
			},
		],
		totals: {
			capabilityCount: 1,
			mappedSkillCount: 2,
			mappedTediCount: 1,
			mappedObjectiveCount: 3,
			mappedAppCount: 4,
		},
	};
	const table = await run("coverage", "get_capability_coverage", report);
	expect(table.split("\n")).toEqual([
		"Capability  Skills  Tedis  Objectives  Apps",
		"Sales            2      1           3     4",
		"Totals: 1 capabilities, 2 mapped skills, 1 mapped tedis, 3 mapped objectives, 4 mapped apps",
	]);
	const json = await run("coverage", "get_capability_coverage", report, true);
	expect(JSON.parse(json)).toEqual(report);
});

test("capabilities unmapped lists skills and objectives with their totals", async () => {
	const report = {
		skills: [
			{
				id: "skill-1",
				title: "Qualify lead",
				slug: null,
				lifecycleState: null,
				paceLayer: null,
				appId: null,
			},
		],
		objectives: [
			{
				id: "objective-1",
				tediId: null,
				title: "Respond faster",
				type: "delivery",
				status: "active",
			},
		],
		totals: {
			unmappedSkillCount: 1,
			unmappedObjectiveCount: 1,
			skillTotal: 7,
			objectiveTotal: 4,
		},
	};
	expect(
		await run("unmapped", "list_unmapped_capability_entities", report),
	).toBe(
		"Unmapped skills: 1 listed / 7 total skills\n  Qualify lead  skill-1\nUnmapped objectives: 1 listed / 4 total objectives\n  Respond faster  objective-1",
	);
});

test("capabilities supports an empty map", async () => {
	const coverage = await run("coverage", "get_capability_coverage", {
		capabilities: [],
		totals: emptyTotals,
	});
	expect(coverage.split("\n")).toEqual([
		"Capability  Skills  Tedis  Objectives  Apps",
		"Totals: 0 capabilities, 0 mapped skills, 0 mapped tedis, 0 mapped objectives, 0 mapped apps",
	]);
	expect(await run("tree", "get_capability_tree", { roots: [] })).toBe(
		"No capabilities.",
	);
});

import { describe, expect, it, vi } from "vite-plus/test";
import {
	codeModeCanonicalDescribeParams,
	codeModeDescribeParams,
	codeModeDiscoveryParams,
	codeModeExecutionParams,
	codeModeReadResultParams,
	codeModeReplayLookupParams,
	parseCodeModeCatalog,
	parseCodeModeCatalogValue,
	parseDescribedCatalog,
} from "./write-codemode";
import {
	replayToolBaseName,
	resolveReplayCatalogEntry,
} from "./write-executor-replay";

async function runGenerated(
	params: Record<string, unknown>,
	discover: object,
	tools = {},
) {
	const args = params.arguments as { code: string };
	return await new Function("discover", "tools", `return (${args.code})()`)(
		discover,
		tools,
	);
}

describe("write discovery contracts", () => {
	it("discovers renamed RPC tools by their persisted endpoint", async () => {
		const hit = {
			tool: "update_projects",
			callable: "projects.update_projects",
			wire: { name: "tedix__update_projects", endpoint: "projects/update" },
		};
		const result = await runGenerated(
			codeModeReplayLookupParams("update_project", "projects/update"),
			{
				search: async (input: { query: string }) => {
					expect(input.query).toBe("projects update");
					return {
						results: [
							hit,
							{ ...hit, wire: { ...hit.wire, endpoint: "projects/delete" } },
						],
					};
				},
			},
		);
		expect(result).toEqual([{ callable: hit.callable, wire: hit.wire }]);
	});
	it("revalidates a hyphenated provider tool from search metadata alone", async () => {
		const wire = { name: "notion__notion-update-page" };
		const annotations = { readOnlyHint: false, destructiveHint: true };
		const describe = vi.fn();
		const result = await runGenerated(
			codeModeReplayLookupParams("notion-update-page"),
			{
				search: async ({
					query,
					includeMetadata,
				}: {
					query: string;
					includeMetadata?: boolean;
				}) => ({
					results:
						query === "notion_update_page" && includeMetadata
							? [
									{
										tool: "notion_update_page",
										callable: "notion.notion_update_page",
										annotations,
										wire,
									},
								]
							: [],
				}),
				describe,
			},
		);
		expect(parseCodeModeCatalogValue(result)).toMatchObject([
			{ name: "notion.notion_update_page", annotations, wire },
		]);
		expect(describe).not.toHaveBeenCalled();
	});
	it("rejects an invalid replay tool name", () => {
		expect(() => codeModeReplayLookupParams('bad";call()')).toThrow();
	});
	it("finds a tedi's own tool when search collapses it onto another tedi", async () => {
		const row = (namespace: string) => ({
			tool: "open_computer",
			callable: `${namespace}.open_computer`,
			annotations: { readOnlyHint: false },
			wire: { name: `${namespace}__open_computer` },
		});
		const result = await runGenerated(
			codeModeReplayLookupParams(replayToolBaseName("cto__open_computer")),
			{
				search: async () => ({
					results: [
						{
							...row("cfo"),
							equivalentTediOwners: [
								{ namespace: "cto", callable: "cto.open_computer" },
							],
						},
					],
				}),
				describe: async () => row("cto"),
			},
		);
		expect(
			resolveReplayCatalogEntry(
				parseCodeModeCatalogValue(result),
				"cto__open_computer",
			),
		).toMatchObject({
			name: "cto.open_computer",
			wire: { name: "cto__open_computer" },
		});
	});
	it.each([
		["run_skill_workflow", "flow.run"],
		["get_skill_workflow_status", "skills.run_workflow_status"],
		["inspect_skill_workflow_run", "skills.inspect_skill_workflow_run"],
		["list_skill_workflow_history", "skills.run_workflow_history"],
	])(
		"recovers %s by wire when search returns only %s",
		async (tool, canonical) => {
			const owners = ["ceo", "cto"].map((namespace) => ({
				namespace,
				callable: `${namespace}.${tool}`,
			}));
			const storedToolId = `cto__${tool}`;
			const search = vi.fn(async () => ({
				results: [
					{
						callable: canonical,
						tool: canonical.split(".")[1],
						equivalentTediOwners: owners,
					},
				],
			}));
			const result = await runGenerated(codeModeReplayLookupParams(tool), {
				search,
				describe: async ({ callable }: { callable: string }) => ({
					callable,
					wire: { name: callable.replace(".", "__") },
				}),
			});
			const entries = parseCodeModeCatalogValue(result);
			expect(search).toHaveBeenCalledTimes(1);
			expect(resolveReplayCatalogEntry(entries, storedToolId)).toMatchObject({
				name: `cto.${tool}`,
				wire: { name: storedToolId },
			});
			expect(
				resolveReplayCatalogEntry(entries, `cfo__${tool}`),
			).toBeUndefined();
		},
	);
	it("drops reads and skills from the search envelope before the planner's cut", async () => {
		const rows = [
			...Array.from({ length: 12 }, (_, i) => ({
				callable: `work.get_${i}`,
				annotations: { readOnlyHint: true },
			})),
			{ name: "a skill without a callable" },
			{ callable: "work.create_work_items", annotations: {} },
		];
		const result = await runGenerated(codeModeDiscoveryParams("q"), {
			search: async () => ({ results: rows, namespaces: {}, meta: {} }),
		});
		expect(result.map((row: { callable: string }) => row.callable)).toEqual([
			"work.create_work_items",
		]);
	});
	it("fetches a union input schema without the output schema", async () => {
		const parameters = {
			type: "object",
			properties: {
				content: { anyOf: [{ type: "string" }, { type: "object" }] },
			},
		};
		const callable = "os.create_os_output";
		const result = await runGenerated(codeModeDescribeParams(callable), {
			describe: async (input: { callable: string }) =>
				input.callable === callable
					? {
							callable,
							authorized: false,
							parameters,
							outputSchema: { type: "object" },
						}
					: null,
		});
		expect(result).toEqual([{ callable, authorized: false, parameters }]);
	});
});

const notionCallable = "notion.notion_update_page";

it.each([
	["search", codeModeDiscoveryParams("notion update")],
	["describe", codeModeDescribeParams(notionCallable)],
	[
		"bare canonical name",
		codeModeCanonicalDescribeParams("notion_update_page"),
	],
	["qualified canonical name", codeModeCanonicalDescribeParams(notionCallable)],
] as const)("preserves approval facts through %s", async (_path, params) => {
	const metadata = {
		"com.tedix/policy": {
			riskTier: "bounded_write",
			blastRadius: "single_resource",
			argumentPolicy: "notion_page_update",
		},
		"com.tedix/connectedTool": {
			providerId: "notion",
			toolName: "notion-update-page",
		},
	};
	const hit = {
		callable: notionCallable,
		annotations: { readOnlyHint: false, destructiveHint: true },
		_meta: metadata,
	};
	const result = await runGenerated(params, {
		search: async () => ({ results: [hit] }),
		describe: async (input: { callable: string }) =>
			input.callable === notionCallable ? hit : null,
	});
	expect(
		parseCodeModeCatalog({
			content: [{ type: "text", text: JSON.stringify(result) }],
		})[0]?._meta,
	).toEqual(metadata);
});

describe("schemas kept behind a Code Mode result handle", () => {
	const wrap = (result: unknown) => ({
		structuredContent: { executionId: "exec-1", result },
	});
	const kept = (handle: string) =>
		wrap({ __tedix_result_handle: true, handle });
	const parameters = {
		type: "object",
		properties: { appId: { type: "string" } },
		required: ["appId"],
	};

	it("pages a kept describe result back into the full schema", async () => {
		const text = JSON.stringify([{ callable: "apps.update_app", parameters }]);
		const pages = new Map([
			[0, { text: text.slice(0, 40), nextOffset: 40 }],
			[40, { text: text.slice(40) }],
		]);
		const catalog = await parseDescribedCatalog(kept("exec-1"), (params) =>
			runGenerated(params, {
				read_result: async ({
					handle,
					offset,
				}: {
					handle: string;
					offset: number;
				}) => wrap(handle === "exec-1" ? pages.get(offset) : null),
			}),
		);
		expect(catalog).toEqual([
			{ name: "apps.update_app", inputSchema: parameters },
		]);
	});

	it("rejects an invalid handle without reading pages", async () => {
		const readPage = vi.fn();
		expect(await parseDescribedCatalog(kept('"); evil("'), readPage)).toEqual(
			[],
		);
		expect(readPage).not.toHaveBeenCalled();
	});
});

it("keeps delimiters in generated calls as argument data", async () => {
	const value =
		'\"); throw new Error("injected"); // </script><script> & \\ \n\u2028\u2029';
	const echo = async (input: unknown) => input;
	const search = vi.fn(async () => ({ results: [] }));
	await runGenerated(codeModeDiscoveryParams(value), { search });
	expect(search).toHaveBeenCalledWith(
		expect.objectContaining({ query: value }),
	);
	await expect(
		runGenerated(
			codeModeExecutionParams("tools.write", { value }),
			{},
			{ write: echo },
		),
	).resolves.toEqual({ value });
	await expect(
		runGenerated(codeModeReadResultParams(value, 42), { read_result: echo }),
	).resolves.toMatchObject({ handle: value, offset: 42 });
});

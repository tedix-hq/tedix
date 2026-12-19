import { expect, test } from "bun:test";
import {
	chmod,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	exportMemoryBundle,
	importMemoryBundle,
	readMemory,
	readMemoryRevisions,
} from "./memory";
import { parseOptions } from "./options";
import type { NativeToolContext } from "./work";

test("memory import keeps the connection selector and submits the file to the selected workspace", async () => {
	const directory = await mkdtemp(join(tmpdir(), "tedix-memory-import-"));
	try {
		const file = join(directory, "memory.jsonl");
		const bundle = '{"value":"one"}\n';
		await writeFile(file, bundle);
		const workspaceId = crypto.randomUUID();
		const { options } = parseOptions([
			"--workspace",
			"connect",
			"memory",
			"import",
			file,
			"--workspace",
			workspaceId,
		]);
		expect(options.workspace).toBe("connect");
		const client = {
			async runCode(source: string) {
				expect(source).toBe(
					`async () => await home.import_memory_bundle(${JSON.stringify({
						target: { kind: "workspace", workspaceId },
						bundle,
					})})`,
				);
				return { result: { imported: 1 } };
			},
		};
		expect(
			await importMemoryBundle(client, options.positionals!, {
				...options.memoryTransfer,
				json: false,
			}),
		).toBe("Imported 1 memory revisions.");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

function fixture(
	verb: string,
	tool: string,
	endpoint: string,
	response: unknown,
	decisionId?: string,
) {
	const expectedInput = decisionId ? { decisionId } : {};
	const descriptor = (name: string, endpoint: string) => ({
		name,
		endpoint,
		toolRowId: name,
		eligible: true,
		authorized: true,
		schemaFreshness: {
			source: "orpc",
			sourceRef: endpoint,
			sourceHash: "fixture",
			syncedAt: "2026-12-01T00:00:00Z",
		},
	});
	const native = descriptor(`tedix__${tool}`, endpoint);
	const row = {
		callable: `memory.${tool}`,
		authorized: true,
		native,
		schemaFreshness: native.schemaFreshness,
		parameters: {
			type: "object",
			properties: decisionId ? { decisionId: { type: "string" } } : {},
			additionalProperties: false,
		},
		outputSchema: { type: "object" },
	};
	const client = {
		getTimeoutMs: () => 10_000,
		async callTool(name: string, input: unknown) {
			switch (name) {
				case "get_info":
					return {
						nativeContext: {
							version: 1,
							surface: "mcp-gateway",
							appId: "app",
							appSlug: "tedix",
							organizationId: "fictional-orchard",
							actor: { authType: "apiKey" },
							nativeTransportAvailable: true,
						},
						nativeCatalog: {
							status: "usable",
							search: descriptor("search", "catalog/search"),
							describe: descriptor("describe", "catalog/describe"),
						},
					};
				case "search":
					expect(input).toMatchObject({ namespace: "memory", query: tool });
					return { results: [row] };
				case "describe":
					expect(input).toEqual({ callable: row.callable });
					return row;
				case native.name:
					expect(input).toEqual(expectedInput);
					return response;
				default:
					throw new Error(`Unexpected tool ${name}`);
			}
		},
	} as NativeToolContext["client"];
	return {
		client,
		positionals: [verb],
		workspace: "fixture",
		mcpUrl: "https://mcp.tedix.test/mcp",
	};
}

test("memory health reads Brain findings and preserves counts and sample evidence", async () => {
	const report = {
		checkedAt: "2026-12-01T00:00:00Z",
		unusedDays: 90,
		staleDays: 30,
		orphanWindow: 200,
		note: "Reads before tracking began may be missing.",
		graphLayer: { configured: false },
		findings: [
			{
				kind: "unused",
				count: 500,
				capped: true,
				samples: [
					{
						factId: "fact-1",
						tediId: null,
						text: "The orchard opens in March.",
						detail: "Last retrieved 100 days ago.",
						confidence: 0.8,
						source: null,
						sourceUrl: null,
						sourceSessionId: null,
						reviewStatus: null,
						createdAt: null,
						lastVerifiedAt: null,
						lastAccessedAt: null,
					},
				],
			},
			{ kind: "contradiction", count: 0, capped: false, samples: [] },
		],
	};
	const ctx = fixture(
		"health",
		"get_memory_health_findings",
		"memoryGraph/healthFindings",
		report,
	);
	expect(JSON.parse(await readMemory({ ...ctx, json: true }))).toEqual(report);
	const display = await readMemory({ ...ctx, json: false });
	expect(display).toContain("500+  Facts unused in the last 90 days");
	expect(display).toContain("0  Facts that contradict another current fact");
	expect(display).toContain("The orchard opens in March.");
	expect(display).toContain("Last retrieved 100 days ago.");
});

test("memory domains reads the organization domain list", async () => {
	const result = {
		domains: [
			{
				id: "d1",
				organizationId: "fictional-orchard",
				name: "Orchard",
				description: "Seasonal operations",
			},
		],
	};
	const ctx = fixture(
		"domains",
		"list_domains",
		"memoryGraph/listDomains",
		result,
	);
	expect(JSON.parse(await readMemory({ ...ctx, json: true }))).toEqual(result);
	expect(await readMemory({ ...ctx, json: false })).toBe(
		"Orchard  Seasonal operations",
	);
});

test("memory similar forwards the decision ID and includes the precedent outcome", async () => {
	const result = {
		decisions: [
			{
				decisionId: "orchard-plan",
				action: "Open the orchard in March",
				rationale: "The trees are ready",
				outcomeStatus: "success",
				confidence: 0.9,
				score: 0.2,
			},
		],
		meta: { degraded: false, source: "neo4j" },
	};
	const ctx = fixture(
		"similar",
		"find_similar_decisions",
		"memoryGraph/graph/similarDecisions",
		result,
		"spring-plan",
	);
	const args = ["-w", "connect", "memory", "similar", "spring-plan"];
	const { command, options } = parseOptions([...args, "--json"]);
	expect(command).toBe("memory");
	const positionals = options.positionals ?? [];
	expect(
		JSON.parse(await readMemory({ ...ctx, positionals, json: options.json })),
	).toEqual(result);
	expect(await readMemory({ ...ctx, positionals, json: false })).toBe(
		"orchard-plan  success  Open the orchard in March",
	);
});

test("memory revisions forwards the limit and renders recent revisions as text or JSON", async () => {
	const revision = {
		factId: "guide",
		factPreview: "Current guide",
		revisionId: "guide-v2",
		revision: 2,
		writtenAt: "2026-12-11T12:02:00Z",
		actorId: "guide-editor",
		actorKind: "user",
		source: "memory_graph_review",
	};
	const client = {
		runCode: async (source: string) => {
			expect(source).toBe(
				'async () => await home.list_memory_revisions({"limit":5})',
			);
			return { revisions: [revision] };
		},
	};
	const { command, options } = parseOptions([
		"-w",
		"connect",
		"memory",
		"revisions",
		"--limit",
		"5",
	]);
	expect(command).toBe("memory");
	const args = options.positionals ?? [];
	expect(await readMemoryRevisions(client, args, options)).toContain(
		'2026-12-11T12:02:00Z  user guide-editor  memory_graph_review  guide #2  "Current guide"',
	);
	expect(
		JSON.parse(
			await readMemoryRevisions(client, args, { ...options, json: true }),
		),
	).toEqual({
		revisions: [revision],
	});
});

test("memory export keeps -w as the profile and writes the workspace bundle privately", async () => {
	const row = {
		revisionId: "r1",
		key: "guide",
		revision: 1,
		hash: "abc",
		value: "x",
	};
	const bundle = `${JSON.stringify(row)}\n`;
	const client = {
		runCode: async (source: string) => {
			expect(source).toBe(
				'async () => await os.export_os_workspace_memory({"workspaceId":"w-1"})',
			);
			return { bundle, keys: 1, revisions: 1 };
		},
	};
	const dir = await mkdtemp(join(tmpdir(), "memory-export-"));
	const out = join(dir, "mem.json");
	const { options } = parseOptions([
		"-w",
		"connect",
		"memory",
		"export",
		"--workspace",
		"w-1",
		"-o",
		out,
	]);
	expect(options.workspace).toBe("connect");
	expect(options.memoryTransfer).toEqual({ workspace: "w-1", out });
	expect(
		await exportMemoryBundle(client as never, ["export"], {
			...options.memoryTransfer,
			json: false,
		}),
	).toContain("Wrote 1 revisions of 1 memory keys");
	expect(await readFile(out, "utf8")).toBe(bundle);
	expect((await stat(out)).mode & 0o777).toBe(0o600);
	await expect(
		exportMemoryBundle(client as never, ["export"], { out, json: false }),
	).rejects.toThrow("exactly one of --workspace");

	await writeFile(out, "old");
	await chmod(out, 0o644);
	await exportMemoryBundle(client as never, ["export"], {
		workspace: "w-1",
		out,
		json: false,
	});
	expect(await readFile(out, "utf8")).toBe(bundle);
	expect((await stat(out)).mode & 0o777).toBe(0o600);
});

test("memory export names the unreadable line without creating a file", async () => {
	const dir = await mkdtemp(join(tmpdir(), "memory-export-"));
	try {
		const out = join(dir, "mem.json");
		const client = {
			runCode: async () => ({
				bundle: '{"key":"guide","revisionId":"r1","hash":"abc"}\n\nnot JSON\n',
				keys: 1,
				revisions: 2,
			}),
		};
		await expect(
			exportMemoryBundle(client as never, ["export"], {
				workspace: "w-1",
				out,
				json: false,
			}),
		).rejects.toThrow(
			"The memory export contained an unreadable revision line (line 3)",
		);
		await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await rm(dir, { recursive: true });
	}
});

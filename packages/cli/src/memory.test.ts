import { expect, onTestFinished, test } from "bun:test";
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

async function bundlePath() {
	const directory = await mkdtemp(join(tmpdir(), "tedix-memory-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "memory.jsonl");
}

function gatewayClient(
	namespace: string,
	tools: Record<string, (input: unknown) => unknown>,
) {
	return {
		async runCode(source: string) {
			return {
				result: await new Function(namespace, `return (${source})()`)(tools),
			};
		},
	};
}

test("memory import keeps the connection selector and submits the file to the selected workspace", async () => {
	const file = await bundlePath();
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
	const client = gatewayClient("home", {
		import_memory_bundle(input) {
			expect(input).toEqual({
				target: { kind: "workspace", workspaceId },
				bundle,
			});
			return { imported: 1 };
		},
	});
	expect(
		await importMemoryBundle(client, options.positionals ?? [], {
			...options.memoryTransfer,
			json: options.json,
		}),
	).toBe("Imported 1 memory revisions.");
});

function nativeMemoryContext(
	tool: string,
	endpoint: string,
	response: unknown,
	expectedInput: Record<string, unknown> = {},
) {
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
		parameters: { type: "object" },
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
					return { results: [row] };
				case "describe":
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
		],
	};
	const ctx = nativeMemoryContext(
		"get_memory_health_findings",
		"memoryGraph/healthFindings",
		report,
	);
	const positionals = ["health"];
	expect(
		JSON.parse(await readMemory({ ...ctx, positionals, json: true })),
	).toEqual(report);
	const display = await readMemory({ ...ctx, positionals, json: false });
	expect(display).toContain("500+  Facts unused in the last 90 days");
	expect(display).toContain("The orchard opens in March.");
	expect(display).toContain("Last retrieved 100 days ago.");
});

test("memory domains reads the organization domain list", async () => {
	const ctx = nativeMemoryContext("list_domains", "memoryGraph/listDomains", {
		domains: [
			{
				id: "d1",
				organizationId: "fictional-orchard",
				name: "Orchard",
				description: "Seasonal operations",
			},
		],
	});
	expect(
		await readMemory({ ...ctx, positionals: ["domains"], json: false }),
	).toBe("Orchard  Seasonal operations");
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
	const ctx = nativeMemoryContext(
		"find_similar_decisions",
		"memoryGraph/graph/similarDecisions",
		result,
		{ decisionId: "spring-plan" },
	);
	const positionals = ["similar", "spring-plan"];
	expect(
		JSON.parse(await readMemory({ ...ctx, positionals, json: true })),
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
	const client = gatewayClient("home", {
		list_memory_revisions(input) {
			expect(input).toEqual({ limit: 5 });
			return { revisions: [revision] };
		},
	});
	const { options } = parseOptions(["memory", "revisions", "--limit", "5"]);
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
	const bundle =
		'{"revisionId":"r1","key":"guide","revision":1,"hash":"abc","value":"x"}\n';
	const client = gatewayClient("os", {
		export_os_workspace_memory(input) {
			expect(input).toEqual({ workspaceId: "w-1" });
			return { bundle, keys: 1, revisions: 1 };
		},
	});
	const out = await bundlePath();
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
	const exportBundle = () =>
		exportMemoryBundle(client, options.positionals ?? [], {
			...options.memoryTransfer,
			json: options.json,
		});
	expect(await exportBundle()).toContain("Wrote 1 revisions of 1 memory keys");
	expect(await readFile(out, "utf8")).toBe(bundle);
	expect((await stat(out)).mode & 0o777).toBe(0o600);
	await expect(
		exportMemoryBundle(client, ["export"], { out, json: false }),
	).rejects.toThrow("exactly one of --workspace");

	await writeFile(out, "old");
	await chmod(out, 0o644);
	await exportBundle();
	expect(await readFile(out, "utf8")).toBe(bundle);
	expect((await stat(out)).mode & 0o777).toBe(0o600);
});

test("memory export names the unreadable line without creating a file", async () => {
	const out = await bundlePath();
	const client = gatewayClient("os", {
		export_os_workspace_memory: () => ({
			bundle: '{"key":"guide","revisionId":"r1","hash":"abc"}\n\nnot JSON\n',
			keys: 1,
			revisions: 2,
		}),
	});
	await expect(
		exportMemoryBundle(client, ["export"], {
			workspace: "w-1",
			out,
			json: false,
		}),
	).rejects.toThrow(
		"The memory export contained an unreadable revision line (line 3)",
	);
	await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
});

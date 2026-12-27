import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOP_LEVEL_COMMANDS } from "./command-registry";

// Preload only in subprocesses: command implementations and their renderers stay real.
async function installTransportFixtures(src: string) {
	const { spyOn } = await import("bun:test");
	const { TedixHomeClient } = await import(`${src}/home-client.ts`);
	const org = "99999999-9999-4999-8999-999999999999";
	const descriptor = (callable: string, endpoint: string) => ({
		name: callable.replace(".", "__"),
		endpoint,
		toolRowId: "fixture-row",
		eligible: true,
		authorized: true,
		schemaFreshness: {
			source: "orpc",
			sourceRef: endpoint,
			sourceHash: "fixture",
			syncedAt: "2026-01-01T00:00:00Z",
		},
	});
	const tool = (callable: string, endpoint: string, result: unknown) => {
		const native = descriptor(callable, endpoint);
		return {
			catalogRow: {
				callable,
				native,
				authorized: true,
				parameters: { type: "object" },
				schemaFreshness: native.schemaFreshness,
				outputSchema: {},
			},
			result,
		};
	};
	const tools = [
		tool("work.list_work_item_cli_rows", "workItems/listCliProjection", {
			view: "board",
			data: [],
			pagination: { limit: 20, offset: 0, total: 0, hasMore: false },
		}),
		tool(
			"tedis.get_supervisor_activity",
			"dispatcherHealth/getSupervisorActivity",
			{
				total: 1,
				recent: [
					{
						id: org,
						title: "Released fixture",
						liveAt: "2026-01-02T03:04:05Z",
					},
				],
				routing: [
					{
						id: "route-1",
						at: "2026-01-02T01:02:03Z",
						workItemId: org,
						title: "Routed fixture",
						decisionModel: "clef",
						executor: "local:codex",
						likelihood: 0.8,
					},
				],
			},
		),
	];
	spyOn(TedixHomeClient.prototype, "callTool").mockImplementation(
		async (name: string, input: Record<string, unknown>) => {
			if (name === "get_info")
				return {
					nativeContext: {
						version: 1,
						surface: "mcp-gateway",
						appId: "fixture",
						appSlug: "fixture",
						organizationId: org,
						actor: { authType: "user" },
						nativeTransportAvailable: true,
					},
					nativeCatalog: {
						status: "usable",
						search: descriptor("catalog.search", "catalog/search"),
						describe: descriptor("catalog.describe", "catalog/describe"),
					},
				};
			if (name === "catalog__search")
				return { results: tools.map(({ catalogRow }) => catalogRow) };
			if (name === "catalog__describe") {
				const match = tools.find(
					({ catalogRow }) => catalogRow.callable === input.callable,
				);
				if (match) return match.catalogRow;
			}
			const match = tools.find(
				({ catalogRow }) => catalogRow.native.name === name,
			);
			if (match) return match.result;
			throw new Error(`Unscripted tool: ${name}`);
		},
	);
	spyOn(TedixHomeClient.prototype, "runCode").mockImplementation(
		async (source: string) => {
			if (source.includes("codemode.__runtime")) return { organizationId: org };
			if (source.includes("connections.list_organization_account_access")) {
				const account = {
					providerId: "example",
					providerName: "Example",
					accountId: null,
					label: "Archive",
					credentialEvidence: "vault_present",
					ownerClass: "organization",
					ownerUserId: null,
					providerGrants: {
						mode: "selected",
						tediIds: [org],
						skills: [{ id: org, revision: 3 }],
					},
					accountGrants: null,
					resourceConsents: [],
					lastUsedAt: null,
				};
				const hasMore = source.includes('"offset":0');
				return {
					organizationId: org,
					accounts: hasMore
						? Array.from({ length: 20 }, () => ({
								...account,
								label: "Active",
								lastUsedAt: new Date().toISOString(),
							}))
						: [account],
					hasMore,
					verificationComplete: !hasMore,
				};
			}
			if (source.includes("tedis.get_tedi"))
				return { name: "keeper", displayName: "Keeper" };
			if (source.includes("skills.get_skills"))
				return { entry: { title: "Archive mail" } };
			return { fixture: true };
		},
	);
	spyOn(TedixHomeClient.prototype, "askHome").mockResolvedValue({
		run: { id: "fixture-run", status: "completed" },
		assistantMessage: { content: "Fixture answer" },
	});
	spyOn(TedixHomeClient.prototype, "rawRequest").mockResolvedValue({
		events: [],
	});
	const { writeWorkspaceCredentials } = await import(
		`${src}/credential-store.ts`
	);
	writeWorkspaceCredentials("fixture", {
		loginId: "fixture-owner",
		mcpUrl: "http://127.0.0.1:1/mcp",
		oauthTokens: { access_token: "fictional-token", token_type: "Bearer" },
	});
	spyOn(globalThis, "fetch").mockRejectedValue(
		new Error("Unexpected live fetch in JSON contract test"),
	);
}

// One command for each materially different machine output path.
const examples = {
	setup: ["agents", "context", "show"],
	chat: ["Fixture question", "--no-poll", "--no-repo-context"],
	code: ["async () => ({ fixture: true })"],
	work: ["list"],
};
const root = mkdtempSync(join(tmpdir(), "tedix-json-contract-"));
const preload = join(root, "preload.ts");
const cliRunner = join(root, "cli-runner.js");
const cliSource = join(import.meta.dir, "index.ts");
writeFileSync(
	preload,
	`await (${installTransportFixtures.toString()})(${JSON.stringify(import.meta.dir)});`,
);
beforeAll(async () => {
	const build = await Bun.build({
		entrypoints: [cliSource],
		target: "bun",
		minify: true,
	});
	if (!build.success || !build.outputs[0])
		throw new Error("Could not build JSON contract CLI fixture");
	await Bun.write(cliRunner, build.outputs[0]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function run(args: string[], { stdin = "", offline = false } = {}) {
	const config = mkdtempSync(join(root, "config-"));
	const child = Bun.spawn(
		[
			process.execPath,
			...(offline ? [cliRunner] : ["--preload", preload, cliSource]),
			...args,
		],
		{
			env: {
				PATH: process.env.PATH,
				HOME: config,
				TEDIX_CONFIG_DIR: config,
				TEDIX_MCP_URL: "http://127.0.0.1:1/mcp",
				TEDIX_MCP_BEARER_TOKEN: "fictional-token",
				TEDIX_AGENT_SESSION: "codex:11111111-1111-4111-8111-111111111111",
			},
			stdin: new Blob([stdin]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (offline)
			expect(existsSync(join(config, "credentials.json"))).toBe(false);
		return { stdout, stderr, code };
	} finally {
		child.kill();
		await child.exited;
		rmSync(config, { recursive: true, force: true });
	}
}

describe("registry JSON contract", () => {
	for (const [name, args] of Object.entries(examples)) {
		test(`${name} --json follows its declared output`, async () => {
			expect(
				TOP_LEVEL_COMMANDS.find((command) => command.name === name)?.output,
			).toContain("json");
			const result = await run(["-w", "fixture", name, ...args, "--json"]);
			expect(result.code, result.stderr).toBe(0);
			expect(() => JSON.parse(result.stdout)).not.toThrow();
		}, 15_000);
	}

	test("channel emits one NDJSON response per request", async () => {
		expect(
			TOP_LEVEL_COMMANDS.find((command) => command.name === "channel")?.output,
		).toContain("ndjson");
		const result = await run(["-w", "fixture", "channel", "claude", "--json"], {
			stdin:
				'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n',
		});
		expect(result.code, result.stderr).toBe(0);
		expect(
			result.stdout
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toMatchObject([
			{ jsonrpc: "2.0", id: 1, result: {} },
			{ jsonrpc: "2.0", id: 2, result: {} },
		]);
	}, 15_000);

	test("supervise activity emits deployments and routing as JSON", async () => {
		const json = await run([
			"-w",
			"fixture",
			"supervise",
			"activity",
			"--json",
		]);
		expect(json.code, json.stderr).toBe(0);
		expect(JSON.parse(json.stdout)).toMatchObject({
			total: 1,
			recent: [{ title: "Released fixture" }],
			routing: [{ id: "route-1", executor: "local:codex", likelihood: 0.8 }],
		});
	}, 15_000);

	test("connections accounts filters every page and shows agent and skill access", async () => {
		const args = ["-w", "fixture", "connections", "accounts"];
		const [text, json] = await Promise.all([
			run([...args, "--stale"]),
			run([...args, "--stale", "--json"]),
		]);
		expect(text.code, text.stderr).toBe(0);
		expect(text.stdout).toContain(
			"Agent Keeper, Skill Archive mail (revision 3)",
		);
		expect(json.code, json.stderr).toBe(0);
		expect(JSON.parse(json.stdout)).toMatchObject({
			verificationComplete: false,
			accounts: [
				{
					label: "Archive",
					lastUsedAt: null,
					providerGrants: { skills: [{ revision: 3 }] },
				},
			],
		});
	}, 15_000);

	test("JSON errors stay on stderr and honor the literal separator", async () => {
		const [failure, literal] = await Promise.all([
			run(["unknown-command", "--json"], { offline: true }),
			run(["use", "--", "--json"], { offline: true }),
		]);
		expect(failure).toMatchObject({ code: 1, stdout: "" });
		expect(JSON.parse(failure.stderr).error).toContain("Unknown command");
		expect(literal).toMatchObject({ code: 1, stdout: "" });
		expect(literal.stderr).toStartWith('No stored workspace "--json".');
	});
});

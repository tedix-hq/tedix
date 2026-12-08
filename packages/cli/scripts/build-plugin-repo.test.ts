import { describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	claudeDirectoryFiles,
	PLUGIN_REPOSITORY,
	pluginRepoFiles,
	writePluginRepo,
} from "./build-plugin-repo";

const text = (value: string | Uint8Array | undefined) =>
	typeof value === "string" ? value : new TextDecoder().decode(value);

describe("public plugin repository", () => {
	const files = pluginRepoFiles();

	// Devin and the OpenCode adapter read this file, so it stays on Connect; the
	// plugin declares no scopes so consent grants what the user approves.
	test("root mcp.json keeps Connect and declares no scopes", () => {
		const mcp = JSON.parse(text(files.get("mcp.json")));
		expect(mcp.mcpServers.tedix.url).toBe("https://connect.mcp.tedix.dev/mcp");
		const auth = mcp.mcpServers.tedix.extensions["com.openai"].auth;
		expect(auth.baseScopes).toEqual([]);
		expect(auth.defaultScopes).toEqual([]);
	});

	test("ships one plugin for every host and no hooks", () => {
		for (const path of [
			"plugin.json",
			"mcp.json",
			".devin-plugin/plugin.json",
			".opencode-plugin/index.js",
			".claude-plugin/plugin.json",
			".claude-plugin/marketplace.json",
			".codex-plugin/plugin.json",
			".agents/plugins/marketplace.json",
			".mcp.json",
			"README.md",
			"llms-install.md",
			"gemini-extension.json",
			"LICENSE",
			"SECURITY.md",
			".github/workflows/validate.yml",
			".github/workflows/scorecard.yml",
			".github/scripts/validate.mjs",
		])
			expect(files.has(path)).toBe(true);
		expect([...files.keys()].some((path) => path.startsWith("hooks/"))).toBe(
			false,
		);
		for (const path of [
			".claude-plugin/plugin.json",
			".codex-plugin/plugin.json",
		])
			expect(JSON.parse(text(files.get(path)))).not.toHaveProperty("hooks");
		expect([...files.keys()].some((path) => path.startsWith("skills/"))).toBe(
			true,
		);
	});

	test("manifests agree on version and point at the plugin repository", () => {
		const claude = JSON.parse(text(files.get(".claude-plugin/plugin.json")));
		const codex = JSON.parse(text(files.get(".codex-plugin/plugin.json")));
		expect(claude.version).toBe(codex.version);
		expect(claude.repository).toBe(PLUGIN_REPOSITORY);
		expect(claude.privacyPolicyUrl).toBe("https://tedix.dev/privacy/");
		expect(codex.repository).toBe(PLUGIN_REPOSITORY);
		const canonical = JSON.parse(text(files.get("plugin.json")));
		for (const path of [
			".claude-plugin/plugin.json",
			".codex-plugin/plugin.json",
			".devin-plugin/plugin.json",
			"gemini-extension.json",
		])
			expect(JSON.parse(text(files.get(path)))).toMatchObject({
				name: canonical.name,
				version: canonical.version,
			});
	});

	test("Gemini extension points at the same remote MCP server", () => {
		const claude = JSON.parse(text(files.get(".claude-plugin/plugin.json")));
		const gemini = JSON.parse(text(files.get("gemini-extension.json")));
		expect(gemini).toEqual({
			name: "tedix",
			version: claude.version,
			description: claude.description,
			mcpServers: {
				tedix: { httpUrl: "https://connect.mcp.tedix.dev/mcp" },
			},
		});
	});

	test("both marketplaces install the root plugin", () => {
		const claude = JSON.parse(
			text(files.get(".claude-plugin/marketplace.json")),
		);
		const codex = JSON.parse(
			text(files.get(".agents/plugins/marketplace.json")),
		);
		expect(claude.plugins).toEqual([
			expect.objectContaining({ name: "tedix", source: "./" }),
		]);
		expect(codex.plugins[0].source).toEqual({ source: "local", path: "./" });
		const mcp = JSON.parse(text(files.get(".mcp.json")));
		expect(mcp.mcpServers.tedix).toMatchObject({
			type: "http",
			url: "https://connect.mcp.tedix.dev/mcp",
		});
	});

	test("the source checkout's marketplace uses the plugin's description", () => {
		const root = join(import.meta.dir, "../../..");
		const { description } = JSON.parse(
			readFileSync(
				join(root, "plugins/tedix/.claude-plugin/plugin.json"),
				"utf8",
			),
		);
		const marketplace = JSON.parse(
			readFileSync(join(root, ".claude-plugin/marketplace.json"), "utf8"),
		);
		expect(marketplace.description).toBe(description);
		expect(marketplace.plugins[0].description).toBe(description);
	});

	// Unverified organizations may ship only these types to the Claude directory.
	test("the Claude directory branch ships no code and links starters to the release tag", () => {
		const directory = claudeDirectoryFiles();
		for (const path of directory.keys())
			expect(path).toMatch(/(?:^LICENSE|\.(?:md|json|png))$/);
		const { version } = JSON.parse(
			text(directory.get(".claude-plugin/plugin.json")),
		);
		const skill = text(directory.get("skills/tedix-build-app/SKILL.md"));
		expect(skill).toContain(
			`](${PLUGIN_REPOSITORY}/blob/v${version}/skills/tedix-build-app/assets/ui-kit.js)`,
		);
		expect(skill).toContain("](assets/sheet-review/README.md)");
		expect(skill).not.toMatch(/\]\(assets\/[^)]+\.(?:js|ts|tsx)\)/);
	});

	test("a rebuild removes files that are no longer published", () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-plugin-repo-"));
		try {
			writeFileSync(join(dir, "stale.txt"), "old");
			writePluginRepo(dir);
			expect(existsSync(join(dir, "stale.txt"))).toBe(false);
			expect(readFileSync(join(dir, "README.md"), "utf8")).toContain(
				"tedix-hq/tedix-plugins",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the published validator rejects hook source and local dotenv files", () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-plugin-repo-"));
		try {
			writePluginRepo(dir);
			mkdirSync(join(dir, "hooks"));
			writeFileSync(join(dir, "hooks/local.js"), "export {};\n");
			writeFileSync(join(dir, ".env.local"), "EXAMPLE=value\n");
			const result = Bun.spawnSync([
				"node",
				join(dir, ".github/scripts/validate.mjs"),
				dir,
			]);
			expect(result.exitCode).toBe(1);
			expect(result.stderr.toString()).toContain(
				"hooks: must not be published",
			);
			expect(result.stderr.toString()).toContain(
				".env.local: must not be published",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

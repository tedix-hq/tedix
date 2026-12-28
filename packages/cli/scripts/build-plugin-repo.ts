/**
 * Build the public tedix-hq/tedix-plugins tree from plugins/tedix: one
 * repository, one plugin at its root, a manifest per host sharing the same
 * skills and remote MCP server. Lifecycle hook manifests stay in local builds;
 * the OpenCode adapter runs optional hooks through the installed Tedix CLI.
 *
 *   bun packages/cli/scripts/build-plugin-repo.ts <empty-or-existing-dir>
 *
 * `--claude-directory` builds the claude-directory branch instead: the Claude
 * package with only the file types the Claude plugin directory accepts.
 */
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { packageFiles, ROOT } from "./package-plugin";
import { hostManifest } from "./plugin-manifest";

export const PLUGIN_REPOSITORY = "https://github.com/tedix-hq/tedix-plugins";
const MARKETPLACE = "tedix-plugins";

const json = (value: unknown) => `${JSON.stringify(value, null, "\t")}\n`;

function repoOnlyFiles(root: string, prefix = ""): string[] {
	return readdirSync(join(root, prefix), { withFileTypes: true })
		.sort((a, b) => a.name.localeCompare(b.name))
		.flatMap((entry) => {
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			return entry.isDirectory() ? repoOnlyFiles(root, path) : [path];
		});
}
export function pluginRepoFiles(): Map<string, string | Uint8Array> {
	const portable = packageFiles();
	const opencode = packageFiles({ host: "opencode" });
	const files = new Map<string, string | Uint8Array>([
		...packageFiles({ host: "claude" }),
		...packageFiles({ host: "devin" }),
		...opencode,
		...portable,
	]);
	// Devin and the OpenCode adapter read the root mcp.json, so this repository
	// keeps the Connect definition; only the OpenAI directory ZIP uses
	// directory/mcp.json.
	files.set("mcp.json", opencode.get("mcp.json") as Uint8Array);
	const canonical = JSON.parse(
		new TextDecoder().decode(portable.get("plugin.json")),
	);
	const claude = hostManifest(ROOT, "claude");
	const codex = hostManifest(ROOT, "codex");
	const devin = hostManifest(ROOT, "devin");
	delete claude.hooks;
	delete codex.hooks;
	files.set(
		"plugin.json",
		json({ ...canonical, repository: PLUGIN_REPOSITORY }),
	);
	files.set(
		".devin-plugin/plugin.json",
		json({ ...devin, repository: PLUGIN_REPOSITORY }),
	);
	files.set(
		".claude-plugin/plugin.json",
		json({ ...claude, repository: PLUGIN_REPOSITORY }),
	);
	files.set(
		".codex-plugin/plugin.json",
		json({ ...codex, repository: PLUGIN_REPOSITORY }),
	);
	const description = claude.description as string;
	files.set(
		".claude-plugin/marketplace.json",
		json({
			name: MARKETPLACE,
			description,
			owner: { name: "Tedix", url: "https://tedix.dev" },
			plugins: [{ name: "tedix", source: "./", description }],
		}),
	);
	files.set(
		".agents/plugins/marketplace.json",
		json({
			name: MARKETPLACE,
			interface: { displayName: "Tedix" },
			plugins: [
				{
					name: "tedix",
					source: { source: "local", path: "./" },
					policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
					category: "Productivity",
				},
			],
		}),
	);
	// Gemini CLI and Antigravity index repositories with a root
	// gemini-extension.json and the gemini-cli-extension topic.
	const mcpFile = files.get(".mcp.json");
	const mcp = JSON.parse(
		typeof mcpFile === "string" ? mcpFile : new TextDecoder().decode(mcpFile),
	);
	files.set(
		"gemini-extension.json",
		json({
			name: "tedix",
			version: claude.version,
			description,
			mcpServers: { tedix: { httpUrl: mcp.mcpServers.tedix.url } },
		}),
	);
	// Repository-only files (README, install guide, security policy, CI) live
	// under repo/ and never enter a host package.
	for (const path of repoOnlyFiles(join(ROOT, "repo")))
		files.set(path, readFileSync(join(ROOT, "repo", path), "utf8"));
	files.set("LICENSE", readFileSync(resolve(ROOT, "../../LICENSE"), "utf8"));
	for (const path of files.keys()) {
		if (path.startsWith("hooks/"))
			throw new Error("The public plugin repository ships no hooks");
	}
	return files;
}

/**
 * The Claude directory accepts only these file types from organizations it
 * has not verified, so the directory branch ships nothing else.
 */
const CLAUDE_DIRECTORY_TYPES =
	/(?:^|\/)LICENSE$|\.(?:md|txt|json|ya?ml|png|jpe?g|gif|webp|svg)$/;
/**
 * Reading a credential from the user's environment, or passing the whole
 * environment to another program, is a directory policy finding.
 */
const ENVIRONMENT_CREDENTIAL =
	/process\.env|Deno\.env|os\.environ|\$\{?[A-Z][A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIALS?)\b|Bearer \$/;
/**
 * The review skill downloads instructions and sends its result outside the
 * MCP connection, which the directory does not allow. Other builds keep it.
 */
const NOT_IN_CLAUDE_DIRECTORY = "skills/review-tedix/";
const NETWORK_COMMAND = /^\s*(?:\$ )?(?:curl|wget|git clone)\s/m;

/**
 * The tree for the Claude directory's tracked branch: the Claude manifest, the
 * remote connection, skills, icons and a README that says what the plugin
 * sends. Code starters stay on the release tag and skills link to them there.
 */
export function claudeDirectoryFiles(): Map<string, string | Uint8Array> {
	const claude = packageFiles({ host: "claude" });
	const manifest = hostManifest(ROOT, "claude");
	delete manifest.hooks;
	const release = `${PLUGIN_REPOSITORY}/blob/v${manifest.version}`;
	const files = new Map<string, string | Uint8Array>();
	for (const [path, content] of claude)
		if (
			CLAUDE_DIRECTORY_TYPES.test(path) &&
			!path.startsWith(NOT_IN_CLAUDE_DIRECTORY)
		)
			files.set(path, content);
	for (const [path, content] of files) {
		if (!path.endsWith(".md")) continue;
		const dir = dirname(path);
		files.set(
			path,
			new TextDecoder()
				.decode(content as Uint8Array)
				.replace(/\]\(([^)#\s:]+)\)/g, (link, target: string) => {
					const resolved = join(dir, target);
					return claude.has(resolved) && !files.has(resolved)
						? `](${release}/${resolved})`
						: link;
				}),
		);
	}
	files.set(
		".claude-plugin/plugin.json",
		json({ ...manifest, repository: PLUGIN_REPOSITORY }),
	);
	files.set(
		"README.md",
		readFileSync(join(ROOT, "directory/claude-README.md"), "utf8"),
	);
	files.set(
		"SECURITY.md",
		readFileSync(join(ROOT, "repo/SECURITY.md"), "utf8"),
	);
	files.set("LICENSE", readFileSync(resolve(ROOT, "../../LICENSE"), "utf8"));
	for (const [path, content] of files) {
		if (!CLAUDE_DIRECTORY_TYPES.test(path))
			throw new Error(`The Claude directory does not accept ${path}`);
		const text =
			typeof content === "string" ? content : new TextDecoder().decode(content);
		if (
			!/\.(?:png|jpe?g|gif|webp)$/.test(path) &&
			path !== "LICENSE" &&
			ENVIRONMENT_CREDENTIAL.test(text)
		)
			throw new Error(`${path} reads a credential from the environment`);
		if (path.endsWith(".md") && NETWORK_COMMAND.test(text))
			throw new Error(`${path} runs a network command outside the connection`);
	}
	return files;
}

/** Replace everything except .git with a fresh build, so removed files disappear. */
export function writePluginRepo(
	destination: string,
	{ claudeDirectory = false }: { claudeDirectory?: boolean } = {},
): string[] {
	const root = resolve(destination);
	mkdirSync(root, { recursive: true });
	for (const entry of readdirSync(root)) {
		if (entry !== ".git")
			rmSync(join(root, entry), { recursive: true, force: true });
	}
	const files = claudeDirectory ? claudeDirectoryFiles() : pluginRepoFiles();
	for (const [path, content] of files) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	return [...files.keys()].sort();
}

if (import.meta.main) {
	const claudeDirectory = process.argv[2] === "--claude-directory";
	const destination = process.argv[claudeDirectory ? 3 : 2];
	if (!destination) {
		console.error(
			"Usage: bun packages/cli/scripts/build-plugin-repo.ts [--claude-directory] <dir>",
		);
		process.exit(2);
	}
	for (const path of writePluginRepo(destination, { claudeDirectory }))
		console.log(path);
}

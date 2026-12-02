import { afterEach, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeT3, setupT3, t3HasTedix } from "./host-setup";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

it("merges and removes the Tedix MCP server in T3 Code settings while preserving existing entries", () => {
	const root = mkdtempSync(join(tmpdir(), "tedix-t3-setup-"));
	roots.push(root);
	const env = { T3CODE_HOME: root, PATH: "" } as NodeJS.ProcessEnv;
	const settingsDir = join(root, "userdata");
	mkdirSync(settingsDir, { recursive: true });
	writeFileSync(
		join(settingsDir, "settings.json"),
		JSON.stringify(
			{
				providerInstances: { codex: { driver: "codex", enabled: true } },
				mcpServers: { other: { command: "other-mcp" } },
			},
			null,
			2,
		),
	);

	setupT3(env);
	expect(t3HasTedix(env)).toEqual({ installed: true, enabled: true });
	const parsed = JSON.parse(
		readFileSync(join(settingsDir, "settings.json"), "utf8"),
	);
	expect(parsed.providerInstances.codex.enabled).toBe(true);
	expect(parsed.mcpServers.other).toEqual({ command: "other-mcp" });
	expect(parsed.mcpServers.tedix).toEqual({
		url: "https://connect.mcp.tedix.dev/mcp",
	});

	expect(removeT3(env)).toHaveLength(1);
	expect(t3HasTedix(env)).toEqual({ installed: false, enabled: true });
});

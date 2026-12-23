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
import { removeT3, setupT3, t3Status } from "./host-setup";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

it("merges and removes the Tedix MCP server in T3 Code settings while preserving existing entries", () => {
	const root = mkdtempSync(join(tmpdir(), "tedix-t3-setup-"));
	roots.push(root);
	const env = { T3CODE_HOME: root };
	const settingsDir = join(root, "userdata");
	const settingsPath = join(settingsDir, "settings.json");
	const original = {
		providerInstances: { codex: { driver: "codex", enabled: true } },
		mcpServers: { other: { command: "other-mcp" } },
	};
	mkdirSync(settingsDir, { recursive: true });
	writeFileSync(settingsPath, JSON.stringify(original));

	setupT3(env);
	expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
		...original,
		mcpServers: {
			...original.mcpServers,
			tedix: { url: "https://connect.mcp.tedix.dev/mcp" },
		},
	});

	removeT3(env);
	expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual(original);
});

it("reports the version from a single launch of the first working T3 command", () => {
	const root = mkdtempSync(join(tmpdir(), "tedix-t3-setup-"));
	roots.push(root);
	const command = join(root, "t3");
	const launches = join(root, "launches");
	writeFileSync(
		command,
		`#!/bin/sh
printf '%s\\n' "$*" >> "$T3_LAUNCH_LOG"
printf 'T3 Code 0.1.16-beta.1\\n'
`,
		{ mode: 0o700 },
	);

	const status = t3Status({
		T3CODE_CLI_PATH: command,
		T3CODE_HOME: root,
		T3_LAUNCH_LOG: launches,
	});

	expect(status.version).toBe("0.1.16-beta.1");
	expect(readFileSync(launches, "utf8")).toBe("--version\n");
});

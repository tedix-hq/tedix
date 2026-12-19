import { afterEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "jsonc-parser";
import {
	pruneTedixHooks,
	removeFromDevin,
	removeTedix,
} from "./agent-host-remove";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const folder = () => {
	const root = mkdtempSync(join(tmpdir(), "tedix-remove-"));
	roots.push(root);
	return root;
};
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("removing Tedix from an agent", () => {
	it("preserves other Antigravity server entries and comments byte for byte", () => {
		const env = { ANTIGRAVITY_CONFIG_DIR: folder() };
		const path = join(env.ANTIGRAVITY_CONFIG_DIR, "mcp_config.json");
		const config = [
			"{",
			'  "mcpServers": {',
			'    "tedix": {},',
			'    "tedix" : {},',
			"    // Keep this note about calendar.",
			'    "calendar" : { "command":"calendar" }, // keep this too',
			'    "tedix": {"serverUrl":"https://connect.mcp.tedix.dev/mcp"},',
			"    /* notes has its own indent */",
			'\t"notes": {"command": "notes"},',
			'    "tedix": {}',
			"  }",
			"}",
			"",
		].join("\r\n");
		writeFileSync(path, config);

		const run = () => {
			throw new Error("Antigravity removal should edit its config directly");
		};
		expect(removeTedix("antigravity", run, env)).toEqual([
			`removed Tedix from ${path}`,
		]);
		const updated = readFileSync(path, "utf8");
		expect(updated).toBe(
			config
				.replace('"tedix": {},', "")
				.replace('"tedix" : {},', "")
				.replace(", // keep this too", " // keep this too")
				.replace(
					'"tedix": {"serverUrl":"https://connect.mcp.tedix.dev/mcp"}',
					"",
				)
				.replace('{"command": "notes"},', '{"command": "notes"}')
				.replace('"tedix": {}', ""),
		);
		expect(parse(updated)).toEqual({
			mcpServers: {
				calendar: { command: "calendar" },
				notes: { command: "notes" },
			},
		});
		expect(removeTedix("antigravity", run, env)).toEqual([]);
	});

	it("keeps Codex removal results when hooks.json is malformed", () => {
		const home = folder();
		const path = join(home, "hooks.json");
		const malformed = '{"hooks": {},}';
		writeFileSync(path, malformed);
		writeFileSync(
			join(home, "config.toml"),
			'[plugins."tedix@tedix-plugins"]\n[marketplaces.tedix-plugins]\n',
		);

		const run = () => ({ status: 0, stdout: "", stderr: "" });
		expect(removeTedix("codex", run, { CODEX_HOME: home })).toEqual([
			"signed Codex out of Tedix",
			"removed the Tedix plugin (tedix@tedix-plugins)",
			"removed the tedix-plugins marketplace",
			`could not read ${path}`,
		]);
		expect(readFileSync(path, "utf8")).toBe(malformed);
	});

	it("still removes Devin hooks when its MCP config is malformed", () => {
		const home = folder();
		const mcpPath = join(home, "mcp_config.json");
		const hooksPath = join(home, "config.json");
		const malformed = '{"mcpServers": {"tedix": {}},}';
		writeFileSync(mcpPath, malformed);
		writeFileSync(
			hooksPath,
			'{"hooks": {"Stop": [{"hooks": [{"command": "tedix hooks capture-stop"}]}]}}',
		);

		expect(removeFromDevin(home)).toEqual([
			`could not read ${mcpPath}`,
			"removed the Tedix hooks",
		]);
		expect(readFileSync(mcpPath, "utf8")).toBe(malformed);
		expect(json(hooksPath)).toEqual({ hooks: {} });
	});

	it("takes only Tedix's hooks out of a hooks file and keeps the person's own", () => {
		const path = join(folder(), "hooks.json");
		writeFileSync(
			path,
			JSON.stringify({
				hooks: {
					SessionStart: [
						{
							hooks: [
								{
									type: "command",
									command: "/Users/a/.local/bin/tedix hooks session-start",
								},
							],
						},
					],
					Stop: [
						{
							hooks: [
								{ type: "command", command: "tedix hooks capture-stop" },
								{ type: "command", command: "say done" },
							],
						},
					],
				},
				other: true,
			}),
		);
		const done: string[] = [];
		chmodSync(path, 0o644);
		expect(pruneTedixHooks(path, done)).toBe(true);
		expect(statSync(path).mode & 0o777).toBe(0o644);
		expect(json(path)).toEqual({
			hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
			other: true,
		});
		expect(pruneTedixHooks(path, done)).toBe(false);
		expect(done).toEqual([]);
	});
});

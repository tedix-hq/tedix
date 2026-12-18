import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "jsonc-parser";
import { pruneTedixHooks, removeTedix } from "./agent-host-remove";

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
		expect(pruneTedixHooks(path)).toBe(true);
		expect(json(path)).toEqual({
			hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
			other: true,
		});
		expect(pruneTedixHooks(path)).toBe(false);
	});
});

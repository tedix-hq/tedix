import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hookName as commandHook, packageFiles, ROOT } from "./package-plugin";

const decode = (files: Map<string, Uint8Array>, name: string) =>
	JSON.parse(new TextDecoder().decode(files.get(name)!));

/** The hook name after the missing-CLI guard, or undefined for another command. */
const hookName = (handler: any): string | undefined =>
	commandHook(handler.command);

describe("plugin packager", () => {
	test("cloud has one identity and no local or operational files", () => {
		const files = packageFiles();
		expect(files.has("skills/tedix-session-guide/SKILL.md")).toBe(true);
		expect(files.has("skills/review-tedix/references/AGENT-REVIEW.md")).toBe(
			true,
		);
		expect(
			new TextDecoder().decode(files.get("skills/review-tedix/SKILL.md")!),
		).not.toContain("github.com/tedix-hq/tedix/blob/main/AGENT-REVIEW.md");
		expect(files.has("mcp.json")).toBe(true);
		expect(
			[...files.keys()].some((name) => /^(hooks\/|review\/|\.)/.test(name)),
		).toBe(false);
		// Skill assets are starter files people copy (for example a gadget's
		// server.ts); no other script or source file ships in the plugin.
		expect(
			[...files.keys()].some(
				(name) =>
					/\.(py|ts)$/.test(name) && !/^skills\/[^/]+\/assets\//.test(name),
			),
		).toBe(false);
		expect(decode(files, "plugin.json").name).toBe("tedix");
		expect(decode(files, "mcp.json").mcpServers.tedix).toMatchObject({
			url: "https://directory.mcp.tedix.dev/mcp",
			extensions: {
				"com.openai": {
					auth: {
						baseScopes: [],
						defaultScopes: [],
					},
				},
			},
		});
		expect(
			decode(files, "plugin.json").extensions["com.openai"].review.test_cases,
		).toEqual(
			JSON.parse(readFileSync(join(ROOT, "review/cases.json"), "utf8")),
		);
	});

	test("a local bearer is only an explicit environment reference", () => {
		const files = packageFiles({
			host: "claude",
			local: true,
			mcpUrl: "http://localhost:3000/mcp",
			mcpBearerEnv: "TEDIX_MCP_BEARER_TOKEN",
		});
		expect(decode(files, ".mcp.json").mcpServers.tedix.headers).toEqual({
			Authorization: "Bearer ${TEDIX_MCP_BEARER_TOKEN}",
		});
		for (const options of [
			{},
			{ host: "claude" },
			{ host: "claude", local: true },
			{
				host: "claude",
				local: true,
				mcpUrl: "http://localhost:3000/mcp",
				mcpBearerEnv: "secret-token",
			},
		])
			expect(() =>
				packageFiles({ mcpBearerEnv: "TOKEN", ...options }),
			).toThrow();
	});
});

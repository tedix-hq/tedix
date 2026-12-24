import { describe, expect, test } from "bun:test";
import { packageFiles } from "./package-plugin";

const decode = (files: Map<string, Uint8Array>, name: string) =>
	JSON.parse(new TextDecoder().decode(files.get(name)!));

describe("plugin packager", () => {
	test("the directory bundle includes review material and excludes local files", () => {
		const files = packageFiles();
		expect(files.has("skills/review-tedix/references/AGENT-REVIEW.md")).toBe(
			true,
		);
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
		expect(decode(files, "mcp.json").mcpServers.tedix.url).toBe(
			"https://directory.mcp.tedix.dev/mcp",
		);
		const cases = decode(files, "plugin.json").extensions["com.openai"].review
			.test_cases;
		expect(cases.positive.length).toBeGreaterThan(0);
		expect(cases.negative.length).toBeGreaterThan(0);
	});

	test("a local bearer is only an explicit environment reference", () => {
		const local = {
			host: "claude",
			local: true,
			mcpUrl: "http://localhost:3000/mcp",
			mcpBearerEnv: "TEDIX_MCP_BEARER_TOKEN",
		};
		const files = packageFiles(local);
		expect(decode(files, ".mcp.json").mcpServers.tedix.headers).toEqual({
			Authorization: "Bearer ${TEDIX_MCP_BEARER_TOKEN}",
		});
		// HTTPS keeps URL validation from masking a missing local-only guard.
		expect(() =>
			packageFiles({
				...local,
				local: false,
				mcpUrl: "https://example.test/mcp",
			}),
		).toThrow();
		expect(() => packageFiles({ ...local, mcpUrl: undefined })).toThrow();
		expect(() =>
			packageFiles({ ...local, mcpBearerEnv: "secret-token" }),
		).toThrow();
	});
});

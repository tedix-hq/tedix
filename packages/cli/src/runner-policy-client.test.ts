import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeWorkspaceCredentials } from "./credential-store";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";
import { runnerPolicyReadArgs } from "./runner-policy-client";
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("runnerPolicyReadArgs", () => {
	it("routes the policy read across shared Connect and direct organization profiles", () => {
		const root = mkdtempSync(join(tmpdir(), "tedix-runner-policy-"));
		roots.push(root);
		const env = {
			TEDIX_CONFIG_DIR: join(root, "tedix"),
			PATH: "",
		} as NodeJS.ProcessEnv;
		writeWorkspaceCredentials(
			"connect",
			{ loginId: "user-1", mcpUrl: TEDIX_CONNECT_MCP_URL },
			{ configDir: env.TEDIX_CONFIG_DIR },
		);
		writeWorkspaceCredentials(
			"example",
			{
				loginId: "user-1",
				org: "org_example",
				mcpUrl: "https://example-unified.mcp.tedix.dev/mcp",
			},
			{ configDir: env.TEDIX_CONFIG_DIR },
		);
		expect(
			runnerPolicyReadArgs(
				{ workspace: "connect", organization: "org_other" },
				env,
			),
		).toEqual([
			"--workspace",
			"connect",
			"--organization",
			"org_other",
			"work",
			"runner-policy-get",
			"--json",
		]);
		expect(
			runnerPolicyReadArgs(
				{ workspace: "example", organization: "org_example" },
				env,
			),
		).toEqual([
			"--workspace",
			"example",
			"work",
			"runner-policy-get",
			"--json",
		]);
		expect(
			runnerPolicyReadArgs(
				{ workspace: "example", organization: "org_example" },
				{ ...env, TEDIX_EXTERNAL_AGENT: "codex-local-fixture" },
			),
		).toEqual([
			"--workspace",
			"example",
			"--organization",
			"org_example",
			"work",
			"runner-policy-get",
			"--json",
		]);
	});
});

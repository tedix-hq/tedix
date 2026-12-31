import { afterEach, expect, it } from "bun:test";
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

it("scopes runner policy reads for Connect, direct profiles, and external agents", () => {
	const root = mkdtempSync(join(tmpdir(), "tedix-runner-policy-"));
	roots.push(root);
	const configDir = join(root, "tedix");
	const env = { TEDIX_CONFIG_DIR: configDir };
	const direct = { workspace: "example", organization: "org_example" };
	writeWorkspaceCredentials(
		"connect",
		{ loginId: "user-1", mcpUrl: TEDIX_CONNECT_MCP_URL },
		{ configDir },
	);
	writeWorkspaceCredentials(
		direct.workspace,
		{
			loginId: "user-1",
			org: direct.organization,
			mcpUrl: "https://example-unified.mcp.tedix.dev/mcp",
		},
		{ configDir },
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
		"--input",
		'{"includeTemporaryPaceLead":true,"includeLimits":true}',
		"--json",
	]);

	const directArgs = runnerPolicyReadArgs(direct, env);
	expect(directArgs[directArgs.indexOf("--workspace") + 1]).toBe(
		direct.workspace,
	);
	expect(directArgs).not.toContain("--organization");

	const agentArgs = runnerPolicyReadArgs(direct, {
		...env,
		TEDIX_EXTERNAL_AGENT: "codex-local-fixture",
	});
	expect(agentArgs[agentArgs.indexOf("--workspace") + 1]).toBe(
		direct.workspace,
	);
	expect(agentArgs[agentArgs.indexOf("--organization") + 1]).toBe(
		direct.organization,
	);
});

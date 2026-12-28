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

it("shares only overlapping reads with the same login, organization and model list", async () => {
	const { shareRunnerPolicyRead } = await import("./runner-policy-flight");
	const configDir = mkdtempSync(join(tmpdir(), "runner-flight-"));
	roots.push(configDir);
	const env = { TEDIX_CONFIG_DIR: configDir };
	const login = (loginId: string) =>
		writeWorkspaceCredentials(
			"connect",
			{ loginId, oauthTokens: { token_type: "Bearer", access_token: loginId } },
			{ configDir },
		);
	login("one");
	let calls = 0;
	const read = (org = "a", model = "model") =>
		shareRunnerPolicyRead(
			["--workspace", "connect", "--organization", org],
			[
				"work",
				"runner-policy-get",
				"--input",
				JSON.stringify({ availableModels: [model] }),
			],
			env,
			async () => {
				const revision = ++calls;
				await Bun.sleep(25);
				return { revision };
			},
		);
	const first = await Promise.all([
		read(),
		read(),
		read("b"),
		read("a", "other"),
	]);
	expect(first[0]).toEqual(first[1]);
	expect(calls).toBe(3);
	const second = read();
	login("two");
	await Promise.all([second, read()]);
	expect(calls).toBe(5);
	expect((await read()).revision).toBe(6);
});

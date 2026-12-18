import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { changeAgentContext } from "./agent-context-change";
import { readStore } from "./agent-context-store";
import { resolveAgentContext } from "./agent-context";
import { writeWorkspaceCredentials } from "./credential-store";

// These tests drive chat identity explicitly; a host session id from the
// harness running them must not leak in.
const hostClaudeSession = process.env.CLAUDE_CODE_SESSION_ID;
beforeAll(() => {
	delete process.env.CLAUDE_CODE_SESSION_ID;
});
afterAll(() => {
	if (hostClaudeSession !== undefined)
		process.env.CLAUDE_CODE_SESSION_ID = hostClaudeSession;
});

const PROJECT = "5eed0001-0000-4000-8000-000000000001";
function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: detachedGitEnv(),
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 2000,
	}).trim();
}
function fixture(commit = false) {
	const base = mkdtempSync(join(tmpdir(), "tedix-context-"));
	const cwd = join(base, "repo");
	const configDir = join(base, "config");
	mkdirSync(join(cwd, ".git", "objects"), { recursive: true });
	mkdirSync(join(cwd, ".git", "refs", "heads"), { recursive: true });
	writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
	writeFileSync(
		join(cwd, ".git", "config"),
		'[core]\n\trepositoryformatversion = 0\n\tbare = false\n[user]\n\tname = Context test\n\temail = context@example.invalid\n[remote "origin"]\n\turl = https://example.invalid/repo.git\n',
	);
	writeFileSync(join(cwd, "README.md"), "fixture\n");
	if (commit) git(cwd, ["commit", "--allow-empty", "-m", "fixture"]);
	const opts = { cwd, configDir, sessionId: null as string | null };
	writeWorkspaceCredentials(
		"tedix",
		{
			loginId: "private-operator",
			org: "org_tedix",
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
		},
		opts,
	);
	return { base, opts };
}
function bind(opts: ReturnType<typeof fixture>["opts"]) {
	return changeAgentContext(
		"bind",
		{ workspace: "tedix", projectId: PROJECT },
		opts,
	);
}

describe("local agent context", () => {
	test.each(["null", "{"])("reports invalid store contents %j", (contents) => {
		const { opts } = fixture();
		writeFileSync(join(opts.configDir, "agent-contexts.json"), contents);
		expect(() => readStore(opts)).toThrow(
			"Invalid local agent-context store; inspect setup agents context before enabling reads",
		);
	});

	test("decision capture is an explicit per-organization opt-in that other organizations do not inherit", () => {
		const { opts } = fixture();
		bind(opts);
		expect(resolveAgentContext(opts).decisionCapture).toBeUndefined();
		changeAgentContext("enable-decision-capture", {}, opts);
		changeAgentContext("enable-decision-capture", {}, opts);
		expect(resolveAgentContext(opts).decisionCapture).toBe(true);
		const chat = { ...opts, sessionId: "00000000-0000-4000-8000-000000000001" };
		changeAgentContext(
			"connect",
			{
				workspace: "tedix",
				projectId: "10000000-0000-4000-8000-000000000001",
			},
			chat,
		);
		expect(resolveAgentContext(chat).decisionCapture).toBe(true);
		writeWorkspaceCredentials(
			"customer",
			{
				loginId: "operator",
				org: "org_customer",
				mcpUrl: "https://customer.example.invalid/mcp",
			},
			opts,
		);
		const customer = {
			...opts,
			sessionId: "30000000-0000-4000-8000-000000000001",
		};
		changeAgentContext(
			"connect",
			{ workspace: "customer", projectId: PROJECT },
			customer,
		);
		expect(resolveAgentContext(customer).decisionCapture).toBeUndefined();
		changeAgentContext("disable-decision-capture", {}, chat);
		expect(resolveAgentContext(chat).decisionCapture).toBeUndefined();
		const configPath = join(opts.configDir, "agent-contexts.json");
		expect(
			JSON.parse(readFileSync(configPath, "utf8")).decisionCapture,
		).toEqual([]);
	});

	test("origin/profile drift and implicit retargeting are refused", () => {
		const { opts } = fixture();
		bind(opts);
		git(opts.cwd, [
			"remote",
			"set-url",
			"origin",
			"https://example.invalid/other.git",
		]);
		expect(resolveAgentContext(opts)).toMatchObject({
			status: "invalid",
			message: expect.stringContaining("origin changed"),
		});
		git(opts.cwd, [
			"remote",
			"set-url",
			"origin",
			"https://example.invalid/repo.git",
		]);
		writeWorkspaceCredentials(
			"tedix",
			{
				loginId: "operator",
				org: "org_other",
				mcpUrl: "https://other.mcp.tedix.dev/mcp",
			},
			opts,
		);
		expect(resolveAgentContext(opts)).toMatchObject({
			status: "invalid",
			message: expect.stringContaining("profile changed"),
		});
		expect(() => bind(opts)).toThrow("unbind it explicitly");
	});
});

describe("default organization outside a bound repository", () => {
	function connect(
		opts: ReturnType<typeof fixture>["opts"],
		selected: string[],
	) {
		writeWorkspaceCredentials(
			"connect",
			{
				loginId: "operator",
				org: "incidental_session_tenant",
				mcpUrl: "https://connect.mcp.tedix.dev/mcp",
				oauthTokens: {
					access_token: `e30.${Buffer.from(JSON.stringify({ tedixSelectedOrganizations: selected })).toString("base64url")}.sig`,
					token_type: "Bearer",
				},
			},
			opts,
		);
	}
	function outside(
		opts: ReturnType<typeof fixture>["opts"],
		env: Record<string, string>,
	) {
		return {
			configDir: opts.configDir,
			cwd: join(opts.cwd, ".."),
			sessionId: null,
			env,
		};
	}

	test("never guesses among several organizations", () => {
		const { opts } = fixture();
		connect(opts, ["org_tedix", "org_customer"]);
		const resolve = (env: Record<string, string>) =>
			resolveAgentContext({ ...outside(opts, env), allowDefault: true });
		expect(resolve({ TEDIX_WORKSPACE: "connect" }).status).toBe("unbound");
		expect(
			resolve({
				TEDIX_WORKSPACE: "connect",
				TEDIX_ORGANIZATION: "org_unselected",
			}).status,
		).toBe("unbound");
		expect(
			resolve({
				TEDIX_WORKSPACE: "connect",
				TEDIX_ORGANIZATION: "org_customer",
			}),
		).toMatchObject({
			status: "bound",
			contextSource: "default",
			org: "org_customer",
			organization: "org_customer",
		});
		connect(opts, ["org_customer"]);
		expect(resolve({ TEDIX_WORKSPACE: "connect" })).toMatchObject({
			org: "org_customer",
			organization: "org_customer",
		});
		// A tenant profile serves only its own organization.
		expect(
			resolve({ TEDIX_WORKSPACE: "tedix", TEDIX_ORGANIZATION: "org_other" })
				.status,
		).toBe("unbound");
	});
});

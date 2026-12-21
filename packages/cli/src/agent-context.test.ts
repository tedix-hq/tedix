import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { changeAgentContext } from "./agent-context-change";
import { resolveAgentContext } from "./agent-context";
import { writeWorkspaceCredentials } from "./credential-store";

const PROJECT = "5eed0001-0000-4000-8000-000000000001";
function setOrigin(cwd: string, repo: string) {
	writeFileSync(
		join(cwd, ".git", "config"),
		`[remote "origin"]\n\turl = https://example.invalid/${repo}.git\n`,
	);
}
function fixture() {
	const base = mkdtempSync(join(tmpdir(), "tedix-context-"));
	const cwd = join(base, "repo");
	const configDir = join(base, "config");
	mkdirSync(join(cwd, ".git", "objects"), { recursive: true });
	mkdirSync(join(cwd, ".git", "refs", "heads"), { recursive: true });
	writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
	setOrigin(cwd, "repo");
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
	return { opts };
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
		expect(resolveAgentContext(opts)).toMatchObject({
			status: "invalid",
			message: expect.stringContaining("agent-context store"),
		});
	});

	test("decision capture is an explicit per-organization opt-in that other organizations do not inherit", () => {
		const { opts } = fixture();
		bind(opts);
		expect(resolveAgentContext(opts).decisionCapture).toBeUndefined();
		changeAgentContext("enable-decision-capture", {}, opts);
		expect(resolveAgentContext(opts).decisionCapture).toBe(true);
		changeAgentContext("enable-decision-capture", {}, opts);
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
		const other = resolveAgentContext(customer);
		expect(other).toMatchObject({ status: "bound", org: "org_customer" });
		expect(other.decisionCapture).toBeUndefined();
		changeAgentContext("disable-decision-capture", {}, chat);
		const revoked = resolveAgentContext(chat);
		expect(revoked).toMatchObject({ status: "bound", org: "org_tedix" });
		expect(revoked.decisionCapture).toBeUndefined();
	});

	test("origin/profile drift and implicit retargeting are refused", () => {
		const { opts } = fixture();
		bind(opts);
		setOrigin(opts.cwd, "other");
		expect(resolveAgentContext(opts).status).toBe("invalid");
		setOrigin(opts.cwd, "repo");
		expect(resolveAgentContext(opts).status).toBe("bound");
		writeWorkspaceCredentials(
			"tedix",
			{
				loginId: "operator",
				org: "org_other",
				mcpUrl: "https://other.mcp.tedix.dev/mcp",
			},
			opts,
		);
		expect(resolveAgentContext(opts).status).toBe("invalid");
		expect(() => bind(opts)).toThrow();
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

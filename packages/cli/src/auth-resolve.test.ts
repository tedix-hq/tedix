import { writeWorkspaceCredentials } from "./credential-store";
import { parseOptions } from "./options";
import { validatedLoginTenant } from "./oauth-tenant";
import { afterEach, describe, expect, test, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeExternalAgentProfile } from "./external-agent-profile-slots";
import { printAuthStatus, resolveAuth } from "./auth-resolve";
import { resolveStoredLoginAuth } from "./auth-resolve";
import { runAuthCommand } from "./cli-account-commands";

describe("tenant-targeted login validation", () => {
	test("rejects tenantless and wrong-tenant Tedix tokens", () => {
		expect(() =>
			validatedLoginTenant({
				isTedixHosted: true,
				expectedTenant: "org_tedix",
				tokenClaims: {
					azp: "tedix-cli",
					tenants: { org_other: {} },
					token_type: "access_token",
				},
			}),
		).toThrow("no signed membership");
		expect(() =>
			validatedLoginTenant({
				isTedixHosted: true,
				expectedTenant: "org_tedix",
				tokenClaims: {
					dct: "org_other",
					tenants: { org_tedix: {} },
				},
			}),
		).toThrow("returned tenant org_other");
	});
});

const bindingDirs: string[] = [];
const bindingEnv = [
	"TEDIX_CONFIG_DIR",
	"TEDIX_AGENT_SESSION",
	"TEDIX_EXTERNAL_AGENT",
	"TEDIX_MCP_BEARER_TOKEN",
	"TEDIX_MCP_API_KEY",
	"TEDIX_WORKSPACE",
] as const;

afterEach(() => {
	for (const dir of bindingDirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

async function withEnv(
	values: Partial<Record<(typeof bindingEnv)[number], string>>,
	run: () => Promise<void>,
) {
	const saved = new Map(bindingEnv.map((k) => [k, process.env[k]]));
	for (const key of bindingEnv) delete process.env[key];
	for (const [key, value] of Object.entries(values)) {
		process.env[key] = value;
	}
	try {
		await run();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/**
 * End-to-end proof of the cross-organization guard: the shared workspace
 * selection can move underneath a running session, and `resolveAuth` must
 * refuse rather than authenticate against the workspace it drifted to.
 */
describe("resolveAuth session/workspace binding", () => {
	function bindSessionTo(workspace: string) {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-auth-binding-"));
		bindingDirs.push(configDir);
		writeExternalAgentProfile(
			workspace,
			{
				organizationId: "org-id",
				principalId: "principal-id",
				key: "claude-code-example",
				displayName: "Agent",
				aihClient: {
					clientId: "fixture-client",
					clientSecret: "fixture-secret",
					tokenUrl: "https://auth.example.test/token",
					resource: "https://example.test/mcp",
				},
				scopes: ["platform:admin"],
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				createdAt: "2026-07-22T00:00:00.000Z",
				sessions: {
					"claude-code:s1": {
						id: "session-id",
						externalSessionKey: "claude-code:s1",
						harness: "claude-code",
						harnessVersion: "1.0.0",
						modelProvider: "anthropic",
						modelId: "claude-opus-5",
						modelVersion: "claude-opus-5",
						startedAt: "2026-07-22T00:00:00.000Z",
					},
				},
			},
			{ configDir },
		);
		return configDir;
	}

	test("refuses when the resolved workspace is not the session's", async () => {
		const configDir = bindSessionTo("acme-chat-recovery");
		await withEnv(
			{ TEDIX_CONFIG_DIR: configDir, TEDIX_AGENT_SESSION: "claude-code:s1" },
			async () => {
				const error = await resolveAuth({} as never).then(
					() => null,
					(caught: unknown) => caught as Error,
				);
				expect(error).toBeInstanceOf(Error);
				expect(error?.message).toContain("acme-chat-recovery");
				expect(error?.message).toContain("claude-code:s1");
			},
		);
	});
});

test("tokenless canonical state cannot select stored login or resurrect alias authority", async () => {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-tokenless-status-"));
	bindingDirs.push(configDir);
	const saved = Object.fromEntries(
		bindingEnv.map((key) => [key, process.env[key]]),
	);
	const output = spyOn(console, "log").mockImplementation(() => {});
	try {
		for (const key of bindingEnv) delete process.env[key];
		process.env.TEDIX_CONFIG_DIR = configDir;
		const stale = {
			loginId: "user",
			mcpUrl: "https://unused.example/mcp",
			sessionJwt: "stale",
			refreshJwt: "stale",
			oauthClientInformation: { client_id: "client" },
		};
		writeWorkspaceCredentials("empty", stale);
		let refreshCalls = 0;
		expect(
			await resolveStoredLoginAuth("empty", {
				refreshSession: async () => {
					refreshCalls++;
					return "failed";
				},
			}),
		).toEqual({ auth: null });
		expect(refreshCalls).toBe(0);
		const { options } = parseOptions(["--json", "--workspace", "empty"]);
		printAuthStatus(options);
		const status = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
		expect(status.wouldUse).toBe("none");
		expect(status.storedLogin.accessToken).toBeNull();
		expect(status.mcpUrl).toBe(options.url);

		writeWorkspaceCredentials("invalidated", {
			loginId: "user",
			mcpUrl: "https://connect.mcp.tedix.dev/mcp",
			oauthRefreshInvalidated: true,
			oauthTokens: {
				token_type: "Bearer",
				access_token: "stale-access",
				refresh_token: "stale-refresh",
			},
		});
		const { options: invalidatedOptions } = parseOptions([
			"--json",
			"--workspace",
			"invalidated",
		]);
		printAuthStatus(invalidatedOptions);
		const invalidatedStatus = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
		expect(invalidatedStatus.wouldUse).toBe("none");
		expect(invalidatedStatus.storedLogin.refreshInvalidated).toBe(true);
		expect(invalidatedStatus.storedLogin.hasRefreshToken).toBe(true);
	} finally {
		output.mockRestore();
		for (const key of bindingEnv) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test.each([
	{ workspace: "nosuch", json: false, source: "none", exitCode: 1 },
	{ workspace: "nosuch", json: true, source: "none", exitCode: 1 },
	{ workspace: "connect", json: false, source: "stored-login", exitCode: 0 },
	{ workspace: "connect", json: true, source: "stored-login", exitCode: 0 },
])(
	"auth status for $workspace exits $exitCode (JSON: $json)",
	async ({ workspace, json, source, exitCode }) => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-auth-status-"));
		bindingDirs.push(configDir);
		writeWorkspaceCredentials(
			"connect",
			{
				loginId: "test-user",
				mcpUrl: "https://example.test/mcp",
				oauthTokens: { token_type: "Bearer", access_token: "fixture-access" },
			},
			{ configDir },
		);

		const savedExitCode = process.exitCode ?? 0;
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			await withEnv({ TEDIX_CONFIG_DIR: configDir }, async () => {
				process.exitCode = 0;
				const { options } = parseOptions([
					"-w",
					workspace,
					"auth",
					"status",
					...(json ? ["--json"] : []),
				]);
				await runAuthCommand(options);
				const stdout = output.mock.calls
					.map(([line]) => String(line))
					.join("\n");
				if (json) {
					expect(JSON.parse(stdout).wouldUse).toBe(source);
				} else {
					expect(stdout).toContain(`selected source: ${source}`);
				}
				expect(process.exitCode).toBe(exitCode);
			});
		} finally {
			output.mockRestore();
			process.exitCode = savedExitCode;
		}
	},
);

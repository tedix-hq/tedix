import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	resolveExternalAgentAuth,
	startExternalAgentSession,
} from "./external-agent";
import { writeExternalAgentProfile } from "./external-agent-store";

const organizationId = "11111111-1111-4111-8111-111111111111";
const principalId = "33333333-3333-4333-8333-333333333333";
const sessionId = "44444444-4444-4444-8444-444444444444";
const url = "https://gateway.example.test/mcp";
const envKeys = [
	"TEDIX_CONFIG_DIR",
	"TEDIX_ORGANIZATION",
	"TEDIX_EXTERNAL_AGENT",
	"TEDIX_EXTERNAL_AGENT_PRINCIPAL_ID",
	"TEDIX_AGENT_KEY",
	"TEDIX_AGENT_SESSION",
] as const;
const savedEnv = Object.fromEntries(
	envKeys.map((key) => [key, process.env[key]]),
);
const dirs: string[] = [];

afterEach(() => {
	for (const key of envKeys) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "tedix-cloud-auth-"));
	dirs.push(dir);
	Object.assign(process.env, {
		TEDIX_CONFIG_DIR: dir,
		TEDIX_AGENT_SESSION: "codex:cloud-test-session",
	});
	return dir;
}

function enrollStoredKey() {
	writeExternalAgentProfile("cloud", {
		organizationId,
		principalId,
		key: "cloud-test",
		displayName: "cloud-test",
		aihClient: {
			clientId: "fixture-client",
			clientSecret: "fixture-secret",
			tokenUrl: TOKEN_URL,
			resource: "https://example.test/mcp",
		},
		scopes: ["mcp:work.read", "mcp:observe.read"],
		mcpUrl: url,
		createdAt: "2026-10-20T00:00:00.000Z",
		displayNameConfirmedAt: "2026-10-20T00:00:00.000Z",
		sessions: {},
	});
}

function exchange(token: string) {
	return Response.json({
		session: {
			id: sessionId,
			organizationId,
			principalId,
			externalSessionKey: "codex:cloud-test-session",
			harness: "codex",
			harnessVersion: "1.2.3",
			modelProvider: "example",
			modelId: "test-model",
			modelVersion: "test-version",
			identitySource: "explicit",
			status: "active",
			creditEligible: true,
			startedAt: "2026-10-20T00:00:00.000Z",
			lastSeenAt: "2026-10-20T00:00:00.000Z",
			endedAt: null,
			metadata: {},
		},
		credential: {
			accessToken: token,
			clientRecordId: "test-client",
			expiresIn: 120,
			mcpServerUrl: url,
		},
	});
}

const startOptions = {
	workspace: "cloud",
	mcpUrl: url,
	harness: "codex",
	harnessVersion: "1.2.3",
	modelProvider: "example",
	modelId: "test-model",
	modelVersion: "test-version",
};

const TOKEN_URL = "https://auth.example.test/token";

/** Serves the principal's own token mint, then the session exchange. */
function withToken(
	exchangeFetch: () => Response | Promise<Response>,
): (url: string | URL | Request) => Promise<Response> {
	return async (url) =>
		String(url) === TOKEN_URL
			? Response.json({ access_token: "m2m-bearer" })
			: exchangeFetch();
}

test("TEDIX_AGENT_KEY no longer enrolls a cloud agent without the owner", async () => {
	const dir = setup();
	Object.assign(process.env, {
		TEDIX_ORGANIZATION: organizationId,
		TEDIX_EXTERNAL_AGENT: "cloud-test",
		TEDIX_EXTERNAL_AGENT_PRINCIPAL_ID: principalId,
		TEDIX_AGENT_KEY: "bootstrap-secret",
	});
	let exchanges = 0;
	await expect(
		startExternalAgentSession({
			...startOptions,
			fetch: async () => {
				exchanges++;
				return exchange("bearer");
			},
		}),
	).rejects.toThrow();
	expect(exchanges).toBe(0);
	expect(existsSync(join(dir, "external-agents.json"))).toBe(false);
});

test("discarding a revoked credential makes the next request exchange a fresh one", async () => {
	setup();
	enrollStoredKey();
	let exchanges = 0;
	const exchangeFetch = withToken(() => exchange(`bearer-${++exchanges}`));
	await startExternalAgentSession({ ...startOptions, fetch: exchangeFetch });
	const auth = await resolveExternalAgentAuth({
		workspace: "cloud",
		selector: "cloud-test",
		fetch: exchangeFetch,
	});
	const cached = await auth.credentialProvider!();
	expect(await auth.credentialProvider!()).toEqual(cached);
	const before = exchanges;
	auth.discardCredential!();
	expect(await auth.credentialProvider!()).toEqual({
		Authorization: `Bearer bearer-${before + 1}`,
	});
	expect(exchanges).toBe(before + 1);
});

test.each([
	["principal_inactive", "inactive"],
	["enrollment_expired", "expired"],
	["credential_binding_mismatch", "binding"],
	["session_backend_unavailable", "temporarily unavailable"],
])(
	"%s explains recovery without echoing server secrets",
	async (code, message) => {
		setup();
		enrollStoredKey();
		const error = await startExternalAgentSession({
			...startOptions,
			fetch: withToken(() =>
				Response.json({ code, error: "stored-secret" }, { status: 403 }),
			),
		}).catch((error: unknown) => error);
		expect(error).toBeInstanceOf(Error);
		expect(String(error)).toContain(message);
		expect(String(error)).not.toContain("stored-secret");
	},
);

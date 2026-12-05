import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import { ExternalAgentSessionExchangeOutputSchema } from "@tedix/api-contract/contracts/external-agent-identity";
import {
	defaultLocalPrincipalKey,
	enrollExternalAgentPrincipal,
	externalAgentContextOrganization,
	externalAgentEnrollmentStatus,
	externalAgentStatus,
	finishExternalAgentSession,
	renameExternalAgentPrincipal,
	renameNotice,
	resolveExternalAgentAuth,
	startExternalAgentSession,
} from "./external-agent";
import {
	externalAgentProfileSlot,
	externalAgentSessionWorkspaces,
	readBootstrapApproval,
	readExternalAgentProfile,
	writeExternalAgentProfile,
} from "./external-agent-store";
import { setProcessTableReader } from "./host-ancestry";
import type { WorkAttemptStore } from "./work-attempt-store";
import { resolveAgentSession } from "./work-identity";

const ORG = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL = "33333333-3333-4333-8333-333333333333";
const SESSION = "44444444-4444-4444-8444-444444444444";
const dirs: string[] = [];

function shortenExchangeBackoffs() {
	const backoffs: number[] = [];
	const schedule = globalThis.setTimeout;
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
		...args: Parameters<typeof setTimeout>
	) => {
		const delay = args[1];
		if (delay !== undefined && delay <= 2_000) {
			backoffs.push(delay);
			args[1] = 0;
		}
		return schedule(...args);
	}) as typeof setTimeout);
	return { backoffs, restore: () => timer.mockRestore() };
}

const savedEnv = {
	config: process.env.TEDIX_CONFIG_DIR,
	session: process.env.TEDIX_AGENT_SESSION,
	organization: process.env.TEDIX_ORGANIZATION,
};
const nativeSessionEnv = Object.fromEntries(
	[
		"CLAUDE_CODE_SESSION_ID",
		"CLAUDE_PID",
		"CODEX_SESSION_ID",
		"CODEX_THREAD_ID",
		"CODEX_VERSION",
		"CURSOR_TRACE_ID",
	].map((key) => [key, process.env[key]]),
);

afterEach(() => {
	setProcessTableReader(() => []);
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
	if (savedEnv.config === undefined) delete process.env.TEDIX_CONFIG_DIR;
	else process.env.TEDIX_CONFIG_DIR = savedEnv.config;
	if (savedEnv.session === undefined) delete process.env.TEDIX_AGENT_SESSION;
	else process.env.TEDIX_AGENT_SESSION = savedEnv.session;
	if (savedEnv.organization === undefined)
		delete process.env.TEDIX_ORGANIZATION;
	else process.env.TEDIX_ORGANIZATION = savedEnv.organization;
	for (const [key, value] of Object.entries(nativeSessionEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

test("external agent context uses only the selected name of its pinned organization", () => {
	const profile = {
		organizationId: "org-id",
		organizationAliases: ["org_alias"],
	};
	const credential = (
		selected: string[],
		mcpUrl = "https://connect.mcp.tedix.dev/mcp",
	) => ({
		loginId: "fixture",
		mcpUrl,
		oauthTokens: {
			access_token: `x.${Buffer.from(JSON.stringify({ tedixSelectedOrganizations: selected })).toString("base64url")}.x`,
			token_type: "Bearer",
		},
	});
	expect(
		externalAgentContextOrganization(
			profile,
			credential(["org_alias", "other"]),
		),
	).toBe("org_alias");
	expect(
		externalAgentContextOrganization(profile, credential(["other"])),
	).toBeUndefined();
	expect(
		externalAgentContextOrganization(
			profile,
			credential(["org_alias", "org-id"]),
		),
	).toBeUndefined();
	expect(
		externalAgentContextOrganization(
			profile,
			credential(["org_alias"], "https://example.invalid/mcp"),
		),
	).toBeUndefined();
});

function exchangeResponse(): Response {
	return Response.json(
		{
			session: {
				id: SESSION,
				organizationId: ORG,
				principalId: PRINCIPAL,
				externalSessionKey: "codex:session-1",
				harness: "codex",
				harnessVersion: "1.2.3",
				modelProvider: "openai",
				modelId: "gpt-5.6",
				modelVersion: "2026-07-22",
				identitySource: "explicit",
				status: "active",
				creditEligible: true,
				startedAt: new Date().toISOString(),
				lastSeenAt: "2026-07-22T00:00:00.000Z",
				endedAt: null,
				metadata: {},
			},
			credential: {
				accessToken: "short-lived-mcp-token",
				clientRecordId: "client-record-id",
				expiresIn: 300,
				mcpServerUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			},
		},
		{ status: 201 },
	);
}

const M2M = {
	clientId: "m2m-client-id",
	clientSecret: "m2m-client-secret",
	tokenUrl: "https://api.descope.com/oauth2/v1/apps/token",
	resource: "https://tedix-unified.mcp.tedix.dev/mcp",
};

/** What create_external_agent_principal answers for an aih_m2m bootstrap. */
function principalResult() {
	return { result: { id: PRINCIPAL, credential: M2M } };
}

function tokenResponse(): Response {
	return Response.json({
		access_token: "m2m-exchange-bearer",
		expires_in: 600,
		token_type: "Bearer",
	});
}

/** Serves the principal's own token mint, then the session exchange. */
function m2mFetch(
	exchange: (
		url: string | URL | Request,
		init?: RequestInit,
	) => Response | Promise<Response> = () => exchangeResponse(),
) {
	return async (url: string | URL | Request, init?: RequestInit) =>
		String(url) === M2M.tokenUrl ? tokenResponse() : exchange(url, init);
}

describe("external-agent CLI session", () => {
	test("parallel CLI processes share one session credential exchange", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		const callers = 6;
		let ready = 0;
		let exchanges = 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const payload = ExternalAgentSessionExchangeOutputSchema.parse(
			await exchangeResponse().json(),
		);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (new URL(request.url).pathname === "/ready") {
					if (++ready === callers) release();
					await gate;
					return new Response("ready");
				}
				exchanges++;
				await Bun.sleep(250);
				return Response.json(payload, { status: 201 });
			},
		});
		const mcpUrl = new URL("/mcp", server.url).href;
		payload.credential.mcpServerUrl = mcpUrl;
		const {
			id,
			externalSessionKey,
			harness,
			harnessVersion,
			modelProvider,
			modelId,
			modelVersion,
			startedAt,
		} = payload.session;
		writeExternalAgentProfile("tedix", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-ada",
			displayName: "Ada Codex",
			apiKeyId: "22222222-2222-4222-8222-222222222222",
			rawApiKey: "sk_external_test",
			scopes: ["mcp:work.write"],
			mcpUrl,
			createdAt: startedAt,
			sessions: {
				[externalSessionKey]: {
					id,
					externalSessionKey,
					harness,
					harnessVersion,
					modelProvider,
					modelId,
					modelVersion,
					startedAt,
				},
			},
		});
		const modulePath = new URL("./external-agent.ts", import.meta.url).pathname;
		const children = Array.from({ length: callers }, () =>
			Bun.spawn(
				[
					process.execPath,
					"-e",
					`
				import { resolveExternalAgentAuth } from ${JSON.stringify(modulePath)};
				await fetch(${JSON.stringify(new URL("/ready", server.url).href)});
				const auth = await resolveExternalAgentAuth({ workspace: "tedix", selector: "codex-ada", sessionKey: "codex:session-1" });
				console.log(JSON.stringify(auth.headers));
			`,
				],
				{
					env: {
						...process.env,
						TEDIX_CONFIG_DIR: configDir,
						TEDIX_LANE_AGENT_STORE: "",
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			),
		);
		try {
			const results = await Promise.all(
				children.map(async (child) => ({
					code: await child.exited,
					out: await new Response(child.stdout).text(),
					err: await new Response(child.stderr).text(),
				})),
			);
			expect(results).toEqual(
				Array.from({ length: callers }, () => ({
					code: 0,
					out:
						JSON.stringify({ Authorization: "Bearer short-lived-mcp-token" }) +
						"\n",
					err: "",
				})),
			);
			expect(exchanges).toBe(1);
		} finally {
			for (const child of children) child.kill();
			await Promise.all(children.map((child) => child.exited));
			await server.stop(true);
		}
	}, 15_000);

	test("agent finish refuses ambiguous native sessions before writing", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		writeExternalAgentProfile("connect", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-test",
			displayName: "Test Codex",
			apiKeyId: "22222222-2222-4222-8222-222222222222",
			rawApiKey: "sk_external_test",
			scopes: ["mcp:work.write"],
			mcpUrl: "https://example.test/mcp",
			createdAt: "2026-07-22T00:00:00.000Z",
			sessions: {},
		});
		delete process.env.TEDIX_AGENT_SESSION;
		delete process.env.CODEX_SESSION_ID;
		delete process.env.CURSOR_TRACE_ID;
		process.env.CLAUDE_CODE_SESSION_ID = "parent-claude";
		process.env.CODEX_THREAD_ID = "child-codex";
		await expect(
			finishExternalAgentSession({ workspace: "connect" }),
		).rejects.toThrow(
			"Ambiguous native Agent-Session: claude-code:parent-claude, codex:child-codex. Set TEDIX_AGENT_SESSION=<harness>:<id> or use --session to select the current session.",
		);
	});

	test("binding mismatch gives safe recovery without retrying or changing the local session", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:session-1";
		writeExternalAgentProfile("tedix", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-ada",
			displayName: "Ada Codex",
			apiKeyId: "22222222-2222-4222-8222-222222222222",
			rawApiKey: "sk_external_secret",
			scopes: ["platform:admin"],
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			createdAt: "2026-07-22T00:00:00.000Z",
			sessions: {
				"codex:session-1": {
					id: SESSION,
					externalSessionKey: "codex:session-1",
					harness: "codex",
					harnessVersion: "1.2.3",
					modelProvider: "openai",
					modelId: "gpt-5.6",
					modelVersion: "2026-07-22",
					startedAt: new Date().toISOString(),
				},
			},
		});
		const before = externalAgentStatus("tedix");
		let calls = 0;
		await expect(
			resolveExternalAgentAuth({
				workspace: "tedix",
				selector: "codex-ada",
				fetch: async () => {
					calls += 1;
					return Response.json(
						{
							code: "credential_binding_mismatch",
							error: "must-not-leak sk_private",
						},
						{ status: 403 },
					);
				},
			}),
		).rejects.toThrow(
			"External-agent credential does not match the registered principal. Run `tedix agent status` and have an owner inspect the principal credential binding before retrying. The local session is unchanged.",
		);
		expect(calls).toBe(1);
		expect(externalAgentStatus("tedix")).toEqual(before);
	});

	test("evicts an ended local session and prints an exact fresh-session recovery", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:session-1";
		writeExternalAgentProfile("tedix", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-ada",
			displayName: "Ada Codex",
			apiKeyId: "22222222-2222-4222-8222-222222222222",
			rawApiKey: "sk_external_secret",
			scopes: ["platform:admin"],
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			createdAt: "2026-07-22T00:00:00.000Z",
			sessions: {
				"codex:session-1": {
					id: SESSION,
					externalSessionKey: "codex:session-1",
					harness: "codex",
					harnessVersion: "1.2.3",
					modelProvider: "openai",
					modelId: "gpt-5.6",
					modelVersion: "2026-07-22",
					startedAt: new Date().toISOString(),
				},
			},
		});

		await expect(
			resolveExternalAgentAuth({
				workspace: "tedix",
				selector: "codex-ada",
				fetch: async () =>
					Response.json(
						{
							error: "Session exchange rejected",
							code: "session_ended",
						},
						{ status: 409 },
					),
			}),
		).rejects.toThrow(
			'External Agent-Session "codex:session-1" has ended and cannot be reopened.\nThe stale local session was removed.\nStart a fresh immutable session before retrying:\n  export TEDIX_AGENT_SESSION="codex:$(uuidgen',
		);
		expect(externalAgentStatus("tedix")).toMatchObject({
			currentSession: null,
			sessionCount: 0,
		});
		await expect(
			startExternalAgentSession({
				workspace: "tedix",
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				harness: "codex",
				harnessVersion: "1.2.3",
				modelProvider: "openai",
				modelId: "gpt-5.6",
				modelVersion: "2026-07-22",
				fetch: async () =>
					Response.json(
						{
							error: "Session exchange rejected",
							code: "session_ended",
						},
						{ status: 409 },
					),
			}),
		).rejects.toThrow(
			'External Agent-Session "codex:session-1" has ended and cannot be reopened.\nStart a fresh immutable session before retrying:',
		);
	});

	test("retries one compensated server-side session exchange failure", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:session-1";
		writeExternalAgentProfile("tedix", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-ada",
			displayName: "Ada Codex",
			apiKeyId: "22222222-2222-4222-8222-222222222222",
			rawApiKey: "sk_external_secret",
			scopes: ["platform:admin"],
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			createdAt: "2026-07-22T00:00:00.000Z",
			sessions: {},
		});
		let attempts = 0;

		const started = await startExternalAgentSession({
			workspace: "tedix",
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			harness: "codex",
			harnessVersion: "1.2.3",
			modelProvider: "openai",
			modelId: "gpt-5.6",
			modelVersion: "2026-07-22",
			fetch: async () => {
				attempts += 1;
				return attempts === 1
					? Response.json({ error: "Session exchange failed" }, { status: 503 })
					: exchangeResponse();
			},
			createClient: () => ({
				runCode: async () => ({ result: { success: true } }),
				close: async () => {},
			}),
		});

		expect(attempts).toBe(2);
		expect(started.session.externalSessionKey).toBe("codex:session-1");
	});

	test.each(["headers", "body", "late server failure"])(
		"bounds stalled exchange %s without discarding the session or retrying late",
		async (stage) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-deadline-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			process.env.TEDIX_AGENT_SESSION = "codex:session-1";
			writeExternalAgentProfile("tedix", {
				organizationId: ORG,
				principalId: PRINCIPAL,
				key: "codex-ada",
				displayName: "Ada Codex",
				apiKeyId: "key-1",
				rawApiKey: "secret",
				scopes: ["platform:admin"],
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				createdAt: "2026-07-22T00:00:00.000Z",
				sessions: {},
			});
			await startExternalAgentSession({
				workspace: "tedix",
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				harness: "codex",
				harnessVersion: "1.2.3",
				modelProvider: "openai",
				modelId: "gpt-5.6",
				modelVersion: "2026-07-22",
				fetch: m2mFetch(),
			});
			const before = externalAgentStatus("tedix");
			let calls = 0;
			let signal: AbortSignal | null | undefined;
			await expect(
				resolveExternalAgentAuth({
					workspace: "tedix",
					selector: "codex-ada",
					sessionExchangeTimeoutMs: 50,
					fetch: async (_url, init) => {
						calls += 1;
						signal = init?.signal;
						if (stage === "headers") return new Promise<Response>(() => {});
						if (stage === "body") return new Response(new ReadableStream());
						await new Promise((resolve) => setTimeout(resolve, 80));
						return Response.json({ error: "late" }, { status: 503 });
					},
				}),
			).rejects.toThrow("credential exchange timed out");
			expect(signal?.aborted).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(calls).toBe(1);
			expect(externalAgentStatus("tedix")).toEqual(before);
		},
	);

	test("treats post-lock expired deadline as timeout without discarding session or skipping validation", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-deadline-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:session-1";
		writeExternalAgentProfile("tedix", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-ada",
			displayName: "Ada Codex",
			apiKeyId: "key-1",
			rawApiKey: "secret",
			scopes: ["platform:admin"],
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			createdAt: "2026-07-22T00:00:00.000Z",
			sessions: {},
		});
		await startExternalAgentSession({
			workspace: "tedix",
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			harness: "codex",
			harnessVersion: "1.2.3",
			modelProvider: "openai",
			modelId: "gpt-5.6",
			modelVersion: "2026-07-22",
			fetch: m2mFetch(),
		});
		const before = externalAgentStatus("tedix");
		await expect(
			resolveExternalAgentAuth({
				workspace: "tedix",
				selector: "codex-ada",
				sessionExchangeTimeoutMs: 0,
				fetch: async () => {
					throw new Error("should not fetch");
				},
			}),
		).rejects.toThrow(
			"Session exchange timeout must be a positive finite duration",
		);
		let calls = 0;
		const baseNow = Date.now();
		let reads = 0;
		const nowSpy = spyOn(Date, "now").mockImplementation(() => {
			reads += 1;
			return reads === 1 ? baseNow : baseNow + 10;
		});
		try {
			await expect(
				resolveExternalAgentAuth({
					workspace: "tedix",
					selector: "codex-ada",
					sessionExchangeTimeoutMs: 10,
					fetch: async () => {
						calls += 1;
						return exchangeResponse();
					},
				}),
			).rejects.toThrow("credential exchange timed out");
		} finally {
			nowSpy.mockRestore();
		}
		expect(calls).toBe(0);
		expect(externalAgentStatus("tedix")).toEqual(before);
	});

	test.each([
		["immutable conflict", 409, "immutable_session_conflict", 1, false],
		["unknown conflict", 409, undefined, 1, false],
		["server failure", 503, undefined, 2, false],
		["backend busy then success", 503, "session_backend_unavailable", 2, true],
		["network failure", 0, undefined, 1, false],
		["permission denial", 403, "credential_issuance_in_progress", 1, false],
	])(
		"exchange retry boundary: %s",
		async (scenario, status, code, expectedCalls, succeeds) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			process.env.TEDIX_AGENT_SESSION = "codex:session-1";
			writeExternalAgentProfile("tedix", {
				organizationId: ORG,
				principalId: PRINCIPAL,
				key: "codex-ada",
				displayName: "Ada Codex",
				apiKeyId: "22222222-2222-4222-8222-222222222222",
				rawApiKey: "sk_external_secret",
				scopes: ["platform:admin"],
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				createdAt: "2026-07-22T00:00:00.000Z",
				sessions: {},
			});
			const bodies: string[] = [];
			const { backoffs, restore } = shortenExchangeBackoffs();
			try {
				const result = startExternalAgentSession({
					workspace: "tedix",
					mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
					harness: "codex",
					harnessVersion: "1.2.3",
					modelProvider: "openai",
					modelId: "gpt-5.6",
					modelVersion: "2026-07-22",
					fetch: async (_url, init) => {
						bodies.push(String(init?.body));
						if (status === 0) throw new Error(scenario);
						return succeeds && bodies.length === 2
							? exchangeResponse()
							: Response.json({ error: scenario, code }, { status });
					},
				});
				if (succeeds) expect((await result).session.id).toBe(SESSION);
				else
					await expect(result).rejects.toThrow(
						status === 0
							? scenario
							: code === "immutable_session_conflict"
								? 'Agent-Session "codex:session-1" is already registered with a different harness version or model than codex 1.2.3 / openai gpt-5.6.\nA session key is immutable: pass the flags it was registered with (see `tedix agent status`), or start a fresh session:\n  export TEDIX_AGENT_SESSION="codex:$(uuidgen'
								: `External-agent session exchange failed (${status}${code ? `, ${code}` : ""}): ${scenario}. Inspect agent status before retrying; server-side issuance may have changed.`,
					);
				expect(bodies).toHaveLength(expectedCalls);
				expect(new Set(bodies).size).toBe(1);
				expect(backoffs).toHaveLength(expectedCalls - 1);
				if (code === "session_backend_unavailable") {
					expect(backoffs[0]).toBeGreaterThanOrEqual(1_000);
					expect(backoffs[0]).toBeLessThan(2_000);
				}
			} finally {
				restore();
			}
		},
	);

	// Runners sharing one principal burst past the per-minute exchange budget
	// after a restart; a refusal must wait for the next window, not fail.
	test.each([
		["retries in the next minute window", 45_000, 2, true],
		["fails fast when the window opens after the deadline", 5_000, 1, false],
	])(
		"rate-limited exchange %s",
		async (_scenario, secondOfMinuteMs, expectedCalls, succeeds) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			process.env.TEDIX_AGENT_SESSION = "codex:session-1";
			writeExternalAgentProfile("tedix", {
				organizationId: ORG,
				principalId: PRINCIPAL,
				key: "codex-ada",
				displayName: "Ada Codex",
				apiKeyId: "22222222-2222-4222-8222-222222222222",
				rawApiKey: "sk_external_secret",
				scopes: ["platform:admin"],
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				createdAt: "2026-07-22T00:00:00.000Z",
				sessions: {},
			});
			const now = Date.UTC(2026, 11, 3, 0, 18) + secondOfMinuteMs;
			const nowSpy = spyOn(Date, "now").mockReturnValue(now);
			const waits: number[] = [];
			const schedule = globalThis.setTimeout;
			const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
				...args: Parameters<typeof setTimeout>
			) => {
				const delay = args[1];
				// Leave the 30s exchange deadline timer alone.
				if (delay !== undefined && delay < 30_000) {
					waits.push(delay);
					args[1] = 0;
				}
				return schedule(...args);
			}) as typeof setTimeout);
			const bodies: string[] = [];
			try {
				const result = startExternalAgentSession({
					workspace: "tedix",
					mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
					harness: "codex",
					harnessVersion: "1.2.3",
					modelProvider: "openai",
					modelId: "gpt-5.6",
					modelVersion: "2026-07-22",
					fetch: async (_url, init) => {
						bodies.push(String(init?.body));
						return bodies.length === 2
							? exchangeResponse()
							: Response.json(
									{
										error:
											"Session exchange rate limit exceeded; retry shortly",
										code: "exchange_rate_limited",
									},
									{ status: 429 },
								);
					},
				});
				if (succeeds) expect((await result).session.id).toBe(SESSION);
				else
					await expect(result).rejects.toThrow(
						"The session exchange is rate limited.",
					);
				expect(bodies).toHaveLength(expectedCalls);
				expect(new Set(bodies).size).toBe(1);
				if (succeeds) {
					// Past the next UTC minute boundary, spread by jitter.
					expect(waits[0]).toBeGreaterThan(15_000);
					expect(waits[0]).toBeLessThan(25_500);
				}
			} finally {
				timer.mockRestore();
				nowSpy.mockRestore();
			}
		},
	);

	test("parks a first bootstrap on the owner's credential approval and resumes it with the decided request", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "claude-code:session-9";
		const approvalId = "45fe93d1-eba1-4f72-bf95-36842a9693b7";
		const code: string[] = [];
		let approved = false;
		const createClient = () => ({
			runCode: async (source: string) => {
				code.push(source);
				if (source.includes("external.create_external_agent_principal")) {
					if (!approved || !source.includes(approvalId))
						throw new Error(
							`Human approval required. Request ${approvalId} (pending): https://os.example/work/approvals#${approvalId}. Decide in Tedix OS, then retry the identical call with _meta {"com.tedix/approvalRequestId":"${approvalId}"}. No side effect was executed.`,
						);
					return principalResult();
				}
				return { result: { success: true } };
			},
			close: async () => {},
		});
		const fetcher = m2mFetch();
		const start = () =>
			startExternalAgentSession({
				workspace: "tedix",
				workspaceCredential: {
					loginId: "owner",
					oauthTokens: {
						token_type: "Bearer",
						access_token: "oauth",
						refresh_token: "refresh",
					},
					accessTokenExpiresAtSeconds: 1,
					org: "org_tedix",
				},
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				oauthBearer: "oauth",
				harness: "claude-code",
				harnessVersion: "2.0.0",
				modelProvider: "anthropic",
				modelId: "claude-fable-5-1",
				modelVersion: "2026-10-01",
				fetch: fetcher,
				createClient,
				listWorkspaces: async () => [
					{
						org: ORG,
						slug: "tedix",
						name: "Tedix",
						gatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
						descopeTenantId: "org_tedix",
					},
				],
			});

		await expect(start()).rejects.toThrow(
			`External-agent bootstrap is waiting for owner approval ${approvalId}`,
		);
		expect(readBootstrapApproval("tedix")?.approvalRequestId).toBe(approvalId);
		expect(readExternalAgentProfile("tedix")).toBeNull();

		// Still pending: the same request is named, no second one is opened.
		await expect(start()).rejects.toThrow("waiting for owner approval");
		const retries = code.filter((source) =>
			source.includes("external.create_external_agent_principal"),
		);
		expect(retries).toHaveLength(2);
		expect(retries[0]).not.toContain("com.tedix/approvalRequestId");
		// A Code Mode callable takes one argument: the decided request rides
		// inside it as `_meta`, which the gateway strips before fingerprinting.
		// A second positional argument would be dropped and reopen a request.
		const retryArgs = JSON.parse(
			/create_external_agent_principal\((.*)\)$/s.exec(retries[1]!)![1]!,
		) as Record<string, unknown>;
		expect(retryArgs._meta).toEqual({
			"com.tedix/approvalRequestId": approvalId,
		});
		const { _meta: _resume, ...retryInput } = retryArgs;
		expect(retryInput).toEqual(
			JSON.parse(
				/create_external_agent_principal\((.*)\)$/s.exec(retries[0]!)![1]!,
			),
		);

		approved = true;
		await start();
		expect(readBootstrapApproval("tedix")).toBeNull();
		expect(readExternalAgentProfile("tedix")?.aihClient?.clientId).toBe(
			M2M.clientId,
		);
		expect(
			code.filter((source) =>
				source.includes("external.create_external_agent_principal"),
			),
		).toHaveLength(3);
		expect(code.some((source) => source.includes("create_api_key"))).toBe(
			false,
		);
	});

	test("enroll parks and resumes owner approval without opening an Agent-Session", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		const approvalId = "88fe93d1-eba1-4f72-bf95-36842a9693b7";
		let approved = false;
		const code: string[] = [];
		const createClient = () => ({
			runCode: async (source: string) => {
				code.push(source);
				if (source.includes("external.create_external_agent_principal")) {
					if (!approved || !source.includes(approvalId))
						throw new Error(
							`Human approval required. Request ${approvalId} (pending): https://os.example/work/approvals#${approvalId}. Decide in Tedix OS, then retry the identical call with _meta {"com.tedix/approvalRequestId":"${approvalId}"}. No side effect was executed.`,
						);
					return principalResult();
				}
				return { result: { success: true } };
			},
			close: async () => {},
		});
		const enroll = () =>
			enrollExternalAgentPrincipal({
				workspace: "connect",
				organization: "tedix",
				workspaceCredential: {
					loginId: "owner",
					oauthTokens: {
						token_type: "Bearer",
						access_token: "oauth",
						refresh_token: "refresh",
					},
					accessTokenExpiresAtSeconds: 1,
					org: "org_tedix",
				},
				mcpUrl: "https://connect.mcp.tedix.dev/mcp",
				oauthBearer: "oauth",
				agentKey: "codex-enroll",
				displayName: "Ada Codex",
				harness: "codex",
				fetch: m2mFetch(),
				createClient,
				listWorkspaces: async () => [
					{
						org: ORG,
						slug: "tedix",
						name: "Tedix",
						gatewayUrl: "https://connect.mcp.tedix.dev/mcp",
						descopeTenantId: "org_tedix",
					},
				],
			});

		await expect(enroll()).rejects.toThrow(
			`waiting for owner approval ${approvalId}`,
		);
		expect(readBootstrapApproval("connect")?.approvalRequestId).toBe(
			approvalId,
		);
		expect(readExternalAgentProfile("connect")).toBeNull();

		await expect(enroll()).rejects.toThrow("waiting for owner approval");
		approved = true;
		const enrolled = await enroll();
		expect(enrolled.existingProfile).toBe(false);
		expect(enrolled.profile.sessions).toEqual({});
		expect(readBootstrapApproval("connect")).toBeNull();
		expect(externalAgentEnrollmentStatus("connect", "tedix", "codex")).toEqual({
			configured: true,
			namesOrganization: true,
		});

		const again = await enrollExternalAgentPrincipal({
			workspace: "connect",
			organization: "tedix",
			mcpUrl: "https://connect.mcp.tedix.dev/mcp",
			harness: "codex",
		});
		expect(again.existingProfile).toBe(true);
		expect(again.profile.key).toBe("codex-enroll");
	});

	test.each([
		["expired", false],
		["rejected", false],
		["missing", false],
		["rejected", true],
	] as const)(
		"handles a %s parked bootstrap approval (dispatcher resume: %s)",
		async (status, resumeEnrollmentOnly) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			process.env.TEDIX_AGENT_SESSION = "claude-code:session-10";
			const approvalId = "55fe93d1-eba1-4f72-bf95-36842a9693b7";
			const freshId = "88fe93d1-eba1-4f72-bf95-36842a9693b7";
			let nextId = approvalId;
			const sources: string[] = [];
			const createClient = () => ({
				runCode: async (source: string) => {
					if (source.includes("external.create_external_agent_principal")) {
						sources.push(source);
						const resuming = source.includes(approvalId);
						const id = resuming ? approvalId : nextId;
						throw new Error(
							`Human approval required. Request ${id} (${resuming ? status : "pending"}): https://os.example/work/approvals?approval=${id}. No side effect was executed.`,
						);
					}
					return { result: { success: true } };
				},
				close: async () => {},
			});
			const options: Parameters<typeof startExternalAgentSession>[0] = {
				workspace: "tedix",
				workspaceCredential: {
					loginId: "owner",
					oauthTokens: {
						token_type: "Bearer",
						access_token: "oauth",
						refresh_token: "refresh",
					},
					accessTokenExpiresAtSeconds: 1,
					org: "org_tedix",
				},
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				oauthBearer: "oauth",
				harness: "claude-code",
				harnessVersion: "2.0.0",
				modelProvider: "anthropic",
				modelId: "claude-fable-5-1",
				modelVersion: "2026-10-01",
				fetch: m2mFetch(),
				createClient,
				listWorkspaces: async () => [
					{
						org: ORG,
						slug: "tedix",
						name: "Tedix",
						gatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
						descopeTenantId: "org_tedix",
					},
				],
			};
			const start = () => startExternalAgentSession(options);
			await expect(start()).rejects.toThrow("waiting for owner approval");
			expect(readBootstrapApproval("tedix")?.approvalRequestId).toBe(
				approvalId,
			);
			nextId = freshId;
			if (resumeEnrollmentOnly) {
				const resume = () =>
					enrollExternalAgentPrincipal({ ...options, resumeEnrollmentOnly });
				await expect(resume()).rejects.toThrow(`(${status})`);
				await expect(resume()).rejects.toThrow(
					"No matching runner identity approval",
				);
				expect(sources).toHaveLength(2);
				expect(sources[1]).toContain(approvalId);
				expect(readBootstrapApproval("tedix")).toBeNull();
				return;
			}
			await expect(start()).rejects.toThrow(
				`The previous request is ${status}. Decide at https://os.example/work/approvals?approval=${freshId}.`,
			);
			expect(sources).toHaveLength(3);
			expect(sources[1]).toContain(approvalId);
			expect(sources[2]).not.toContain("com.tedix/approvalRequestId");
			expect(readBootstrapApproval("tedix")?.approvalRequestId).toBe(freshId);
		},
	);

	test("replaces a parked bootstrap approval the gateway already consumed once", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "claude-code:session-11";
		const usedId = "66fe93d1-eba1-4f72-bf95-36842a9693b7";
		const freshId = "77fe93d1-eba1-4f72-bf95-36842a9693b7";
		const pendingIds = [usedId, freshId];
		let opens = 0;
		const code: string[] = [];
		const createClient = () => ({
			runCode: async (source: string) => {
				code.push(source);
				if (source.includes("external.create_external_agent_principal")) {
					const args = JSON.parse(
						/create_external_agent_principal\((.*)\)$/s.exec(source)![1]!,
					) as Record<string, unknown>;
					const resume = (args._meta as Record<string, string> | undefined)?.[
						"com.tedix/approvalRequestId"
					];
					if (resume === usedId)
						throw new Error(
							`Request ${usedId} was already used (consumed); an approval runs once.`,
						);
					if (resume === freshId) return principalResult();
					const next = pendingIds[opens++]!;
					throw new Error(
						`Human approval required. Request ${next} (pending): https://os.example/work/approvals#${next}. Decide in Tedix OS, then retry the identical call with _meta {"com.tedix/approvalRequestId":"${next}"}. No side effect was executed.`,
					);
				}
				return { result: { success: true } };
			},
			close: async () => {},
		});
		const start = () =>
			startExternalAgentSession({
				workspace: "tedix",
				workspaceCredential: {
					loginId: "owner",
					oauthTokens: {
						token_type: "Bearer",
						access_token: "oauth",
						refresh_token: "refresh",
					},
					accessTokenExpiresAtSeconds: 1,
					org: "org_tedix",
				},
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				oauthBearer: "oauth",
				harness: "claude-code",
				harnessVersion: "2.0.0",
				modelProvider: "anthropic",
				modelId: "claude-fable-5-1",
				modelVersion: "2026-10-01",
				fetch: m2mFetch(),
				createClient,
				listWorkspaces: async () => [
					{
						org: ORG,
						slug: "tedix",
						name: "Tedix",
						gatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
						descopeTenantId: "org_tedix",
					},
				],
			});

		// First start parks usedId; the owner decides but that run's credential
		// never persisted, so the next start replays a consumed request.
		await expect(start()).rejects.toThrow(
			`waiting for owner approval ${usedId}`,
		);
		expect(readBootstrapApproval("tedix")?.approvalRequestId).toBe(usedId);

		// The consumed replay is dropped and the identical call opens a fresh
		// decision instead of failing on the dead request.
		await expect(start()).rejects.toThrow(
			`waiting for owner approval ${freshId}`,
		);
		expect(readBootstrapApproval("tedix")?.approvalRequestId).toBe(freshId);

		await start();
		expect(readBootstrapApproval("tedix")).toBeNull();
		expect(readExternalAgentProfile("tedix")?.aihClient?.clientId).toBe(
			M2M.clientId,
		);
		const calls = code.filter((source) =>
			source.includes("external.create_external_agent_principal"),
		);
		expect(calls).toHaveLength(4);
		const lastArgs = JSON.parse(
			/create_external_agent_principal\((.*)\)$/s.exec(calls[3]!)![1]!,
		) as Record<string, unknown>;
		expect(lastArgs._meta).toEqual({
			"com.tedix/approvalRequestId": freshId,
		});
	});

	test("bootstraps through Code Mode with an M2M identity and no API key, and reuses the profile without owner OAuth", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "session-1";
		const code: string[] = [];
		const exchangeRequests: Array<{ body: string; headers: Headers }> = [];
		const createClient = ({
			headers,
		}: {
			headers: Record<string, string>;
		}) => ({
			runCode: async (source: string) => {
				code.push(source);
				if (source.includes("external.create_external_agent_principal")) {
					const input = JSON.parse(
						/create_external_agent_principal\((.*)\)$/s.exec(source)![1]!,
					) as Record<string, unknown>;
					expect(input.credentialBindingType).toBe("aih_m2m");
					expect(input.credentialBindingId).toBeUndefined();
					expect(input.mcpServerUrl).toBe(
						"https://tedix-unified.mcp.tedix.dev/mcp",
					);
					return principalResult();
				}
				expect(headers.Authorization).toBe("Bearer short-lived-mcp-token");
				expect(headers["X-API-Key"]).toBeUndefined();
				return { result: { success: true } };
			},
			close: async () => {},
		});
		const tokenRequests: string[] = [];
		const fetcher = async (
			input: string | URL | Request,
			init?: RequestInit,
		): Promise<Response> => {
			const body = String(init?.body);
			const headers = new Headers(init?.headers);
			if (String(input) === M2M.tokenUrl) {
				tokenRequests.push(body);
				expect(new URLSearchParams(body).get("grant_type")).toBe(
					"client_credentials",
				);
				expect(new URLSearchParams(body).get("resource")).toBe(M2M.resource);
				return tokenResponse();
			}
			exchangeRequests.push({ body, headers });
			expect(headers.get("X-API-Key")).toBeNull();
			expect(headers.get("Authorization")).toBe("Bearer m2m-exchange-bearer");
			expect(body).not.toContain("m2m-client-secret");
			return exchangeResponse();
		};

		const started = await startExternalAgentSession({
			workspace: "tedix",
			workspaceCredential: {
				loginId: "owner",

				oauthTokens: {
					token_type: "Bearer",
					access_token: "oauth",
					refresh_token: "refresh",
				},
				accessTokenExpiresAtSeconds: 1,
				org: "org_tedix",
			},
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			oauthBearer: "oauth",
			agentKey: "codex-ada",
			displayName: "Ada Codex",
			harness: "codex",
			harnessVersion: "1.2.3",
			modelProvider: "openai",
			modelId: "gpt-5.6",
			modelVersion: "2026-07-22",
			fetch: fetcher,
			createClient,
			listWorkspaces: async () => [
				{
					org: ORG,
					slug: "tedix",
					name: "Tedix",
					gatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
					descopeTenantId: "org_tedix",
				},
			],
		});
		expect(started.session.externalSessionKey).toBe("codex:session-1");
		expect(code.some((source) => source.includes("create_api_key"))).toBe(
			false,
		);
		expect(
			code.some((source) =>
				source.includes("external.create_external_agent_principal"),
			),
		).toBe(true);
		expect(readExternalAgentProfile("tedix")?.apiKeyId).toBe("");
		expect(externalAgentStatus("tedix").credentialKind).toBe("aih_m2m");

		await startExternalAgentSession({
			workspace: "tedix",
			mcpUrl: "https://unused.example/mcp",
			harness: "codex",
			harnessVersion: "1.2.3",
			modelProvider: "openai",
			modelId: "gpt-5.6",
			modelVersion: "2026-07-22",
			fetch: fetcher,
			createClient,
		});
		expect(
			code.filter((source) =>
				source.includes("external.create_external_agent_principal"),
			),
		).toHaveLength(1);

		const auth = await resolveExternalAgentAuth({
			workspace: "tedix",
			selector: "codex-ada",
			fetch: fetcher,
			createClient,
		});
		expect(auth.headers).toEqual({
			Authorization: "Bearer short-lived-mcp-token",
		});
		const reused = await resolveExternalAgentAuth({
			workspace: "tedix",
			selector: "codex-ada",
			fetch: async () => {
				throw new Error("cache hit must not exchange again");
			},
		});
		expect(reused.headers).toEqual(auth.headers);
		expect(JSON.stringify(externalAgentStatus("tedix"))).not.toContain(
			"short-lived-mcp-token",
		);

		// Credentials persist for server-side reuse: the auth resolution exposes
		// no per-operation `cleanup` revoke, and the CLI never mints-then-revokes
		// a Descope MCP client during normal operation.
		expect(auth.cleanup).toBeUndefined();
		await auth.cleanup?.();
		expect(
			code.some((source) =>
				source.includes("external.revoke_external_agent_mcp_credential"),
			),
		).toBe(false);

		const rendered = JSON.stringify(externalAgentStatus("tedix"));
		expect(rendered).not.toContain("m2m-client-secret");
		expect(
			readFileSync(join(configDir, "external-agents.json"), "utf8"),
		).toContain("m2m-client-secret");

		await finishExternalAgentSession({
			workspace: "tedix",
			idempotencyKey: "diagnostic-session-v1",
			zeroWorkReason: "No board work was claimed.",
			fetch: fetcher,
			createClient,
		});
		// Session teardown revokes the reused client via end_external_agent_session;
		// the CLI never issues a standalone revoke_external_agent_mcp_credential.
		expect(
			code.some((source) =>
				source.includes("external.end_external_agent_session"),
			),
		).toBe(true);
		expect(
			code.some((source) =>
				source.includes("external.revoke_external_agent_mcp_credential"),
			),
		).toBe(false);
		expect(JSON.stringify(externalAgentStatus("tedix"))).not.toContain(
			"codex:session-1",
		);
		// Two explicit starts and one auth cache miss; reuse and teardown do not reissue.
		expect(exchangeRequests).toHaveLength(3);
		// Every exchange minted its own short-lived bearer; none was persisted.
		expect(tokenRequests).toHaveLength(3);
		expect(
			readFileSync(join(configDir, "external-agents.json"), "utf8"),
		).not.toContain("m2m-exchange-bearer");
	});

	test("resumes approved stored-key migration from a new session and saves the M2M binding", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:before-approval";
		const apiKeyId = "22222222-2222-4222-8222-222222222222";
		const scopes = ["mcp:work.read"];
		const approvalId = "45fe93d1-eba1-4f72-bf95-36842a9693b7";
		let requestedInput: Record<string, unknown> | undefined;
		let approved = false;
		writeExternalAgentProfile("tedix", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-ada",
			displayName: "Ada Codex",
			apiKeyId,
			rawApiKey: "sk_external_secret",
			scopes,
			mcpUrl: M2M.resource,
			createdAt: "2026-07-22T00:00:00.000Z",
			sessions: {},
		});
		const options = {
			workspace: "tedix",
			workspaceCredential: { loginId: "owner", org: "org_tedix" },
			mcpUrl: M2M.resource,
			oauthBearer: "oauth",
			harness: "codex",
			harnessVersion: "1.2.3",
			modelProvider: "openai",
			modelId: "gpt-5.6",
			modelVersion: "2026-07-22",
			createClient: () => ({
				runCode: async (source) => {
					const { _meta, ...args } = JSON.parse(
						/create_external_agent_principal\((.*)\)$/s.exec(source)![1]!,
					) as Record<string, unknown>;
					expect(args.migrateStoredKey).toEqual({
						principalId: PRINCIPAL,
						apiKeyId,
					});
					expect(args.scopes).toEqual(scopes);
					if (!approved) {
						expect(_meta).toBeUndefined();
						requestedInput = args;
						throw new Error(
							`Human approval required. Request ${approvalId} (pending): https://os.example/work/approvals#${approvalId}. No side effect was executed.`,
						);
					}
					expect(_meta).toEqual({
						"com.tedix/approvalRequestId": approvalId,
					});
					expect(requestedInput).toEqual(args);
					return principalResult();
				},
				close: async () => {},
			}),
			fetch: m2mFetch((_url, init) => {
				const headers = new Headers(init?.headers);
				expect(headers.get("Authorization")).toBe("Bearer m2m-exchange-bearer");
				expect(headers.get("X-API-Key")).toBeNull();
				return exchangeResponse();
			}),
			listWorkspaces: async () => [
				{
					org: ORG,
					slug: "tedix",
					name: "Tedix",
					gatewayUrl: M2M.resource,
					descopeTenantId: "org_tedix",
				},
			],
		} satisfies Parameters<typeof startExternalAgentSession>[0];
		await expect(startExternalAgentSession(options)).rejects.toThrow(
			`waiting for owner approval ${approvalId}`,
		);
		expect(readExternalAgentProfile("tedix")?.aihClient).toBeUndefined();

		approved = true;
		process.env.TEDIX_AGENT_SESSION = "codex:session-1";
		const started = await startExternalAgentSession(options);
		expect(started.profile.principalId).toBe(PRINCIPAL);
		expect(started.session.externalSessionKey).toBe("codex:session-1");
		expect(readExternalAgentProfile("tedix")?.aihClient).toEqual(M2M);
		expect(readExternalAgentProfile("tedix")?.rawApiKey).toBeUndefined();
		expect(readBootstrapApproval("tedix")).toBeNull();
	});

	test("retries issuance contention beyond the former fixed ceiling", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:session-1";
		writeExternalAgentProfile("tedix", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-ada",
			displayName: "Ada Codex",
			apiKeyId: "22222222-2222-4222-8222-222222222222",
			rawApiKey: "sk_external_secret",
			scopes: ["platform:admin"],
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			createdAt: "2026-07-22T00:00:00.000Z",
			sessions: {},
		});
		const bodies: string[] = [];
		const { backoffs, restore } = shortenExchangeBackoffs();
		try {
			const started = await startExternalAgentSession({
				workspace: "tedix",
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				harness: "codex",
				harnessVersion: "1.2.3",
				modelProvider: "openai",
				modelId: "gpt-5.6",
				modelVersion: "2026-07-22",
				fetch: async (_url, init) => {
					bodies.push(String(init?.body));
					return bodies.length < 5
						? Response.json(
								{
									error: "Credential issuance is busy; retry shortly",
									code: "credential_issuance_in_progress",
								},
								{ status: 409 },
							)
						: exchangeResponse();
				},
			});
			expect(started.session.id).toBe(SESSION);
			expect(bodies).toHaveLength(5);
			expect(new Set(bodies).size).toBe(1);
			expect(backoffs).toEqual([250, 500, 1000, 2000]);
		} finally {
			restore();
		}
	});

	test("settles an unfinished attempt before ending a session", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:session-1";
		const workItemId = "55555555-5555-4555-8555-555555555555";
		const attemptId = "66666666-6666-4666-8666-666666666666";
		writeExternalAgentProfile("tedix", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-ada",
			displayName: "Ada Codex",
			apiKeyId: "22222222-2222-4222-8222-222222222222",
			rawApiKey: "sk_external_secret",
			scopes: ["platform:admin"],
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			createdAt: "2026-07-22T00:00:00.000Z",
			sessions: {
				"codex:session-1": {
					id: SESSION,
					externalSessionKey: "codex:session-1",
					harness: "codex",
					harnessVersion: "1.2.3",
					modelProvider: "openai",
					modelId: "gpt-5.6",
					modelVersion: "2026-07-22",
					startedAt: new Date().toISOString(),
				},
			},
		});
		const sources: string[] = [];
		const removed: string[] = [];
		const attemptStore: WorkAttemptStore = {
			get: () => attemptId,
			set: () => {},
			remove: (_key, expectedAttemptId) => {
				removed.push(expectedAttemptId);
				return true;
			},
		};

		await finishExternalAgentSession({
			workspace: "tedix",
			workItemId,
			idempotencyKey: "finished-session-v1",
			noHandoffReason: "All durable evidence is attached to the Work Item.",
			fetch: m2mFetch(),
			attemptStore,
			createClient: () => ({
				runCode: async (source: string) => {
					sources.push(source);
					return { result: { success: true } };
				},
				close: async () => {},
			}),
		});

		expect(
			sources.map((source) => source.match(/await ([a-z_.]+)\(/)?.[1]),
		).toEqual([
			"external.record_external_agent_knowledge_disposition",
			"work.settle_work_item_attempt",
			"external.end_external_agent_session",
		]);
		expect(sources[1]).toContain(`"id":"${workItemId}"`);
		expect(sources[1]).toContain(`"attemptId":"${attemptId}"`);
		expect(sources[1]).toContain('"outcome":"cancelled"');
		expect(removed).toEqual([attemptId]);
		expect(externalAgentStatus("tedix").currentSession).toBeNull();
	});

	test("stores nothing and issues no API key when principal creation fails", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "session-1";
		const code: string[] = [];
		const createClient = () => ({
			runCode: async (source: string) => {
				code.push(source);
				if (source.includes("external.create_external_agent_principal")) {
					throw new Error("principal failed");
				}
				return { result: { success: true } };
			},
			close: async () => {},
		});
		await expect(
			startExternalAgentSession({
				workspace: "tedix",
				workspaceCredential: {
					loginId: "owner",

					oauthTokens: {
						token_type: "Bearer",
						access_token: "oauth",
						refresh_token: "refresh",
					},
					accessTokenExpiresAtSeconds: 1,
					org: "org_tedix",
				},
				mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				oauthBearer: "oauth",
				agentKey: "codex-ada",
				displayName: "Ada Codex",
				harness: "codex",
				harnessVersion: "1.2.3",
				modelProvider: "openai",
				modelId: "gpt-5.6",
				modelVersion: "2026-07-22",
				createClient,
				listWorkspaces: async () => [
					{
						org: ORG,
						slug: "tedix",
						name: "Tedix",
						gatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
						descopeTenantId: "org_tedix",
					},
				],
			}),
		).rejects.toThrow("principal failed");
		expect(code.some((source) => source.includes("api_key"))).toBe(false);
		expect(readExternalAgentProfile("tedix")).toBeNull();
	});

	function scopesBootstrapClient(code: string[]) {
		return () => ({
			runCode: async (source: string) => {
				code.push(source);
				if (source.includes("external.create_external_agent_principal")) {
					return principalResult();
				}
				return { result: { success: true } };
			},
			close: async () => {},
		});
	}

	function extractPrincipalScopes(code: string[]): unknown {
		const source = code.find((s) =>
			s.includes("external.create_external_agent_principal"),
		);
		const json = source?.slice(
			source.indexOf("{"),
			source.lastIndexOf("}") + 1,
		);
		return json ? (JSON.parse(json) as { scopes?: unknown }).scopes : undefined;
	}

	const bootstrapBase = {
		workspace: "tedix",
		workspaceCredential: {
			loginId: "owner",

			oauthTokens: {
				token_type: "Bearer",
				access_token: "oauth",
				refresh_token: "refresh",
			},
			accessTokenExpiresAtSeconds: 1,
			org: "org_tedix",
		},
		mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
		oauthBearer: "oauth",
		displayName: "Ada Codex",
		harness: "codex",
		harnessVersion: "1.2.3",
		modelProvider: "openai",
		modelId: "gpt-5.6",
		modelVersion: "2026-07-22",
		listWorkspaces: async () => [
			{
				org: ORG,
				slug: "tedix",
				name: "Tedix",
				gatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				descopeTenantId: "org_tedix",
			},
		],
	} as const;

	test.each(["explicit", "terminal", "sole selection"])(
		"Connect bootstrap targets the runtime organization UUID through %s",
		async (mode) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-connect-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			process.env.TEDIX_AGENT_SESSION = "session-1";
			process.env.TEDIX_ORGANIZATION = mode === "terminal" ? "tedix" : "";
			const code: string[] = [];
			const factory = scopesBootstrapClient(code);
			const ownerHeaders: Record<string, string>[] = [];
			const selected =
				mode === "sole selection" ? ["org_tedix"] : ["org_tedix", "org_wrong"];
			const oauthBearer = `x.${Buffer.from(JSON.stringify({ dct: "org_wrong", tedixSelectedOrganizations: selected })).toString("base64url")}.x`;
			const started = await startExternalAgentSession({
				...bootstrapBase,
				workspace: "connect",
				workspaceCredential: {
					...bootstrapBase.workspaceCredential,
					org: "org_wrong",
				},
				mcpUrl: "https://connect.mcp.tedix.dev/mcp",
				oauthBearer,
				organization: mode === "explicit" ? "tedix" : undefined,
				agentKey: "codex-connect",
				fetch: m2mFetch(),
				listWorkspaces: async () => [
					{
						org: "55555555-5555-4555-8555-555555555555",
						slug: "other",
						name: "Other",
						gatewayUrl: "https://other.mcp.tedix.dev/mcp",
						descopeTenantId: "org_wrong",
					},
					...(await bootstrapBase.listWorkspaces()),
				],
				createClient: (options) => {
					if (options.headers.Authorization) ownerHeaders.push(options.headers);
					return factory();
				},
			});
			expect(ownerHeaders[0]?.["X-Tedix-Organization"]).toBe(
				mode === "sole selection" ? "org_tedix" : "tedix",
			);
			expect(started.profile.organizationId).toBe(ORG);
			expect(
				code.find((source) =>
					source.includes("external.create_external_agent_principal"),
				),
			).toContain(`"organizationId":"${ORG}"`);
			// A launched worker names its organization by slug, not UUID.
			for (const organization of ["tedix", "org_tedix", ORG]) {
				const auth = await resolveExternalAgentAuth({
					workspace: "connect",
					selector: "codex-connect",
					organization,
					fetch: m2mFetch(),
				});
				expect(auth.headers).toEqual({
					Authorization: "Bearer short-lived-mcp-token",
				});
			}
			const before = code.length;
			await expect(
				startExternalAgentSession({
					...bootstrapBase,
					workspace: "connect",
					mcpUrl: "https://connect.mcp.tedix.dev/mcp",
					oauthBearer,
					organization: "another",
					listWorkspaces: async () => [
						{
							org: "55555555-5555-4555-8555-555555555555",
							slug: "another",
							name: "Other",
							gatewayUrl: null,
							descopeTenantId: "org_wrong",
						},
					],
					createClient: () => factory(),
					fetch: async () => {
						throw new Error("bootstraps its own principal");
					},
				}),
				// Another organization gets its own principal; the Tedix one is never reused.
			).rejects.toThrow("bootstraps its own principal");
			expect(readExternalAgentProfile("connect")?.organizationId).toBe(ORG);
			await expect(
				resolveExternalAgentAuth({
					workspace: "connect",
					selector: "codex-connect",
					organization: "another",
					fetch: async () => {
						throw new Error("must not exchange");
					},
				}),
			).rejects.toThrow(`Use --organization ${ORG}`);
			// Calls since then were for the other organization's own principal.
			expect(code.slice(before).some((source) => source.includes(ORG))).toBe(
				false,
			);

			// A profile saved before aliases existed learns them at the next start.
			const { organizationAliases: _, ...legacy } =
				readExternalAgentProfile("connect")!;
			writeExternalAgentProfile("connect", legacy);
			await startExternalAgentSession({
				...bootstrapBase,
				workspace: "connect",
				mcpUrl: "https://connect.mcp.tedix.dev/mcp",
				oauthBearer,
				organization: "tedix",
				createClient: () => factory(),
				fetch: m2mFetch(),
			});
			expect(readExternalAgentProfile("connect")?.organizationAliases).toEqual([
				"tedix",
				"org_tedix",
			]);
		},
	);

	test("grants the default MCP capability scopes to the M2M identity", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "session-1";
		const code: string[] = [];

		const started = await startExternalAgentSession({
			...bootstrapBase,
			agentKey: "codex-default",
			fetch: m2mFetch(),
			createClient: scopesBootstrapClient(code),
		});

		expect(extractPrincipalScopes(code)).toEqual([
			...CAPABILITY_SCOPES,
			"connections.execute",
		]);
		expect(started.profile.scopes).toEqual([
			...CAPABILITY_SCOPES,
			"connections.execute",
		]);
	});

	test("honors explicit --agent-scopes opt-in (narrower than the default)", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "session-1";
		const code: string[] = [];

		const started = await startExternalAgentSession({
			...bootstrapBase,
			agentKey: "codex-scoped",
			scopes: ["mcp:tedis.read"],
			fetch: m2mFetch(),
			createClient: scopesBootstrapClient(code),
		});

		expect(extractPrincipalScopes(code)).toEqual(["mcp:tedis.read"]);
		expect(started.profile.scopes).toEqual(["mcp:tedis.read"]);
	});

	test("grants explicitly requested operator scopes", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "session-1";
		const code: string[] = [];

		const started = await startExternalAgentSession({
			...bootstrapBase,
			agentKey: "codex-operator",
			scopes: ["platform:admin", "connections.admin"],
			fetch: m2mFetch(),
			createClient: scopesBootstrapClient(code),
		});

		expect(extractPrincipalScopes(code)).toEqual([
			"platform:admin",
			"connections.admin",
		]);
		expect(started.profile.scopes).toEqual([
			"platform:admin",
			"connections.admin",
		]);
	});

	test.each(["platform:godmode", "work:accept"])(
		"rejects unsupported external-agent scope %s",
		async (scope) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			process.env.TEDIX_AGENT_SESSION = "session-1";

			await expect(
				startExternalAgentSession({
					...bootstrapBase,
					agentKey: "codex-invalid",
					scopes: [scope],
					fetch: m2mFetch(),
					createClient: scopesBootstrapClient([]),
				}),
			).rejects.toThrow(`Unsupported external-agent scope: ${scope}`);
		},
	);

	// Scopes are granted only when the principal is bootstrapped. Reusing a
	// profile skips that block entirely, so an operator who passed
	// --agent-scopes used to get a confident "Started ..." line and LESS
	// privilege than they asked for, with nothing said. That is the one failure
	// a least-privilege control cannot have.
	test("refuses --agent-scopes that an existing principal cannot be granted", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "session-1";

		await startExternalAgentSession({
			...bootstrapBase,
			agentKey: "codex-fixed",
			fetch: m2mFetch(),
			createClient: scopesBootstrapClient([]),
		});

		await expect(
			startExternalAgentSession({
				...bootstrapBase,
				agentKey: "codex-fixed",
				scopes: ["mcp:apps.admin", "work:accept"],
				fetch: m2mFetch(),
				createClient: scopesBootstrapClient([]),
			}),
		).rejects.toThrow(/cannot be applied to an existing principal/);

		// Re-stating the scopes the principal already has is not a privilege
		// change, so it must not become a spurious failure.
		await expect(
			startExternalAgentSession({
				...bootstrapBase,
				agentKey: "codex-fixed",
				scopes: [...CAPABILITY_SCOPES, "connections.execute"],
				fetch: m2mFetch(),
				createClient: scopesBootstrapClient([]),
			}),
		).resolves.toBeDefined();
	});
});

test.each(["same", "different"])(
	"serializes competing first starts for %s principals before issuance",
	async (scenario) => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		let createdPrincipals = 0;
		let exchanges = 0;
		let announce!: () => void;
		let release!: () => void;
		const keyStarted = new Promise<void>((resolve) => {
			announce = resolve;
		});
		const keyGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const common = {
			workspace: "tedix",
			mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
			workspaceCredential: { loginId: "owner", org: "org_tedix" },
			oauthBearer: "owner-token",
			displayName: "Race fixture",
			harness: "codex",
			harnessVersion: "1.2.3",
			modelProvider: "openai",
			modelId: "gpt-5.6",
			modelVersion: "2026-07-22",
			listWorkspaces: async () => [
				{
					org: ORG,
					slug: "tedix",
					name: "Tedix",
					gatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
					descopeTenantId: "org_tedix",
				},
			],
			createClient: () => ({
				runCode: async (source: string) => {
					if (source.includes("external.create_external_agent_principal")) {
						createdPrincipals++;
						announce();
						await keyGate;
						return principalResult();
					}
					throw new Error("Unexpected gateway operation");
				},
				close: async () => {},
			}),
			fetch: m2mFetch(async (_url, init) => {
				exchanges++;
				const input = JSON.parse(String(init?.body));
				const data = (await exchangeResponse().json()) as {
					session: { externalSessionKey: string };
				};
				data.session.externalSessionKey = input.externalSessionKey;
				return Response.json(data, { status: 201 });
			}),
		};
		process.env.TEDIX_AGENT_SESSION = "codex:race-one";
		const first = startExternalAgentSession({
			...common,
			agentKey: "race-one",
		});
		await keyStarted;
		process.env.TEDIX_AGENT_SESSION = "codex:race-two";
		const second = startExternalAgentSession({
			...common,
			agentKey: scenario === "same" ? "race-one" : "race-two",
			notice: () => {},
		});
		const outcomes = Promise.allSettled([first, second]);
		release();
		const results = await outcomes;
		// A different key no longer fails: the second session joins the first
		// principal with its own Agent-Session, and nothing extra is issued.
		expect(results.map((result) => result.status)).toEqual([
			"fulfilled",
			"fulfilled",
		]);
		expect(createdPrincipals).toBe(1);
		expect(exchanges).toBe(2);
		const stored = JSON.parse(
			readFileSync(join(configDir, "external-agents.json"), "utf8"),
		).workspaces.tedix;
		expect(stored.key).toBe("race-one");
		expect(Object.keys(stored.sessions).sort()).toEqual([
			"codex:race-one",
			"codex:race-two",
		]);
	},
);

describe("one profile shared by parallel harness sessions", () => {
	const owner = {
		workspace: "connect",
		workspaceCredential: { loginId: "owner", org: "org_tedix" },
		mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
		oauthBearer: "owner-token",
		harnessVersion: "2.1.293",
		modelProvider: "anthropic",
		modelId: "claude-opus-5-5",
		modelVersion: "claude-opus-5-5",
		listWorkspaces: async () => [
			{
				org: ORG,
				slug: "tedix",
				name: "Tedix",
				gatewayUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
				descopeTenantId: "org_tedix",
			},
		],
	} as const;

	function bootstrapClient(code: string[]) {
		return () => ({
			runCode: async (source: string) => {
				code.push(source);
				if (source.includes("external.create_external_agent_principal"))
					return principalResult();
				return { result: { success: true } };
			},
			close: async () => {},
		});
	}

	// The server echoes the requested tuple, so each harness session keeps its key.
	const echoExchange = m2mFetch(async (_url, init) => {
		const body = JSON.parse(String(init?.body)) as Record<string, string>;
		const response = (await exchangeResponse().json()) as {
			session: Record<string, unknown>;
			credential: unknown;
		};
		return Response.json(
			{
				...response,
				session: {
					...response.session,
					id: crypto.randomUUID(),
					externalSessionKey: body.externalSessionKey,
					harness: body.harness,
					harnessVersion: body.harnessVersion,
					modelProvider: body.modelProvider,
					modelId: body.modelId,
					modelVersion: body.modelVersion,
				},
			},
			{ status: 201 },
		);
	});

	test.each([
		["codex", "CODEX_THREAD_ID"],
		["codex", "CODEX_SESSION_ID"],
		["claude-code", "CLAUDE_CODE_SESSION_ID"],
		["cursor", "CURSOR_TRACE_ID"],
	])(
		"explicit %s harness selects %s among inherited session ids",
		async (harness, nativeKey) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			delete process.env.TEDIX_AGENT_SESSION;
			process.env.CLAUDE_CODE_SESSION_ID = "launcher-claude";
			process.env.CODEX_THREAD_ID = "launcher-codex";
			delete process.env.CODEX_SESSION_ID;
			process.env.CURSOR_TRACE_ID = "launcher-cursor";
			process.env[nativeKey] = "own-session";
			const started = await startExternalAgentSession({
				...owner,
				harness,
				fetch: echoExchange,
				createClient: bootstrapClient([]),
			});
			expect(started.session.externalSessionKey).toBe(`${harness}:own-session`);
			expect(started.session.harness).toBe(harness);
			expect(Object.keys(started.profile.sessions)).toEqual([
				`${harness}:own-session`,
			]);
		},
	);

	test.each([
		["Codex lane launched from Claude Code", "codex", "own-thread"],
		["Claude Code launched from Codex", "claude-code", "own-claude"],
	] as const)(
		"%s registers its own session with no flags beyond the model",
		async (_case, host, own) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			delete process.env.TEDIX_AGENT_SESSION;
			delete process.env.CODEX_SESSION_ID;
			process.env.CODEX_VERSION = "0.163.0";
			process.env.CLAUDE_PID = "900";
			process.env.CLAUDE_CODE_SESSION_ID =
				host === "claude-code" ? own : "launcher-claude";
			process.env.CODEX_THREAD_ID = host === "codex" ? own : "launcher-codex";
			// shell -> host -> shell -> launcher
			const [nearer, further] =
				host === "codex" ? ["codex", "2.1.306"] : ["2.1.306", "codex"];
			setProcessTableReader(() => [
				{ pid: process.pid, ppid: 801, command: "tedix" },
				{ pid: 801, ppid: host === "codex" ? 802 : 900, command: "/bin/zsh" },
				{
					pid: host === "codex" ? 802 : 900,
					ppid: 803,
					command: `/opt/bin/${nearer}`,
				},
				{ pid: 803, ppid: host === "codex" ? 900 : 802, command: "/bin/zsh" },
				{
					pid: host === "codex" ? 900 : 802,
					ppid: 1,
					command: `/opt/bin/${further}`,
				},
			]);
			const started = await startExternalAgentSession({
				...owner,
				harnessVersion: host === "codex" ? undefined : "2.1.306",
				modelProvider: host === "codex" ? "openai" : "anthropic",
				modelId: host === "codex" ? "gpt-6.1-sol" : "claude-opus-5-5",
				modelVersion: undefined,
				fetch: echoExchange,
				createClient: bootstrapClient([]),
			});
			expect(started.session).toMatchObject({
				externalSessionKey: `${host}:${own}`,
				harness: host,
				harnessVersion: host === "codex" ? "0.163.0" : "2.1.306",
				modelVersion:
					host === "codex"
						? "unpinned:gpt-6.1-sol@codex/0.163.0"
						: "unpinned:claude-opus-5-5@claude-code/2.1.306",
			});
			// A later shell with no exports still resolves the same session.
			expect(externalAgentStatus("connect").currentSession).toMatchObject({
				externalSessionKey: `${host}:${own}`,
			});
			// Without process-tree proof the inherited ids stay ambiguous.
			setProcessTableReader(() => []);
			expect(externalAgentStatus("connect").currentSession).toBeNull();
		},
	);

	test("a reported model snapshot is recorded unchanged", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:own-thread";
		const started = await startExternalAgentSession({
			...owner,
			harness: "codex",
			modelVersion: "gpt-6.1-sol-2026-10-01",
			fetch: echoExchange,
			createClient: bootstrapClient([]),
		});
		expect(started.session.modelVersion).toBe("gpt-6.1-sol-2026-10-01");
	});

	test("a missing harness version or model still refuses before bootstrap", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:own-thread";
		delete process.env.CODEX_VERSION;
		const calls: string[] = [];
		await expect(
			startExternalAgentSession({
				...owner,
				harness: "codex",
				harnessVersion: undefined,
				modelId: undefined,
				modelVersion: undefined,
				fetch: async () => {
					calls.push("exchange");
					return exchangeResponse();
				},
				createClient: bootstrapClient(calls),
			}),
		).rejects.toThrow("Missing: --agent-harness-version, --model-id.");
		expect(calls).toEqual([]);
	});

	test.each(["codex:explicit-session", "explicit-session"])(
		"explicit session %s takes precedence over a native session",
		async (session) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			process.env.TEDIX_AGENT_SESSION = session;
			process.env.CLAUDE_CODE_SESSION_ID = "launcher-claude";
			process.env.CODEX_THREAD_ID = "native-codex";
			const started = await startExternalAgentSession({
				...owner,
				harness: "codex",
				fetch: echoExchange,
				createClient: bootstrapClient([]),
			});
			expect(started.session.externalSessionKey).toBe("codex:explicit-session");
		},
	);

	test.each(["missing", "conflicting", "unknown", "ambiguous"])(
		"%s requested-harness identity refuses before bootstrap or exchange",
		async (scenario) => {
			const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
			dirs.push(configDir);
			process.env.TEDIX_CONFIG_DIR = configDir;
			delete process.env.CODEX_SESSION_ID;
			delete process.env.CODEX_THREAD_ID;
			process.env.CLAUDE_CODE_SESSION_ID = "launcher-claude";
			if (scenario === "conflicting")
				process.env.TEDIX_AGENT_SESSION = "claude-code:explicit-session";
			else if (scenario === "unknown")
				process.env.TEDIX_AGENT_SESSION = "unknown:explicit-session";
			else delete process.env.TEDIX_AGENT_SESSION;
			if (scenario === "ambiguous") process.env.CODEX_THREAD_ID = "own-session";
			const calls: string[] = [];
			await expect(
				startExternalAgentSession({
					...owner,
					harness: scenario === "ambiguous" ? undefined : "codex",
					fetch: async () => {
						calls.push("exchange");
						return exchangeResponse();
					},
					createClient: bootstrapClient(calls),
				}),
			).rejects.toThrow(
				scenario === "missing"
					? 'No native Agent-Session for harness "codex"'
					: scenario === "ambiguous"
						? "Multiple harness session IDs are present"
						: `TEDIX_AGENT_SESSION belongs to harness "${scenario === "unknown" ? "unknown" : "claude-code"}", not "codex"`,
			);
			expect(calls).toEqual([]);
			expect(externalAgentStatus("connect").configured).toBe(false);
		},
	);

	test("names a new principal for the machine and user when no key is given", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION =
			"claude-code:11111111-aaaa-4aaa-8aaa-111111111111";
		const code: string[] = [];

		const started = await startExternalAgentSession({
			...owner,
			harness: "claude-code",
			fetch: echoExchange,
			createClient: bootstrapClient(code),
		});

		const key = defaultLocalPrincipalKey();
		expect(started.profile.key).toBe(key);
		expect(started.profile.displayName).toBe(
			`Local coding agents (${os.userInfo().username}@${os.hostname()})`,
		);
		expect(
			code.find((source) =>
				source.includes("external.create_external_agent_principal"),
			),
		).toContain(`"key":"${key}"`);
	});

	test("parallel harness sessions on a machine principal share it with distinct Agent-Sessions", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		const code: string[] = [];
		const notices: string[] = [];

		process.env.TEDIX_AGENT_SESSION =
			"codex:01a0eee2-147e-7493-9c14-e11a4d6d598d";
		const codex = await startExternalAgentSession({
			...owner,
			harness: "codex",
			fetch: echoExchange,
			createClient: bootstrapClient(code),
		});

		process.env.TEDIX_AGENT_SESSION =
			"claude-code:3a7952ab-c045-4521-830c-be30b0b69c03";
		const claude = await startExternalAgentSession({
			...owner,
			harness: "claude-code",
			agentKey: "claude-local",
			fetch: echoExchange,
			createClient: bootstrapClient(code),
			notice: (message) => notices.push(message),
		});

		expect(claude.profile.key).toBe(defaultLocalPrincipalKey());
		expect(claude.profile.principalId).toBe(codex.profile.principalId);
		expect(claude.session.id).not.toBe(codex.session.id);
		expect(Object.keys(claude.profile.sessions).sort()).toEqual([
			"claude-code:3a7952ab-c045-4521-830c-be30b0b69c03",
			"codex:01a0eee2-147e-7493-9c14-e11a4d6d598d",
		]);
		// A differing --agent-key is reported, not fatal, and mints nothing new.
		expect(notices).toEqual([
			expect.stringContaining('--agent-key "claude-local" was ignored'),
		]);
		expect(
			code.filter((source) =>
				source.includes("external.create_external_agent_principal"),
			),
		).toHaveLength(1);
	});

	test("a principal named for another harness is never handed to Claude Code", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		const code: string[] = [];

		process.env.TEDIX_AGENT_SESSION =
			"codex:01a0eee2-147e-7493-9c14-e11a4d6d598d";
		const codex = await startExternalAgentSession({
			...owner,
			harness: "codex",
			agentKey: "codex-gtm-01a0f212",
			displayName: "Codex GTM",
			fetch: echoExchange,
			createClient: bootstrapClient(code),
		});

		const lead = "claude-code:3a7952ab-c045-4521-830c-be30b0b69c03";
		const subagent = "claude-code:4b8a63bc-d156-4f9a-9d3b-f41e2c0d1a77";
		process.env.TEDIX_AGENT_SESSION = lead;
		const claude = await startExternalAgentSession({
			...owner,
			harness: "claude-code",
			fetch: echoExchange,
			createClient: bootstrapClient(code),
		});
		process.env.TEDIX_AGENT_SESSION = subagent;
		const child = await startExternalAgentSession({
			...owner,
			harness: "claude-code",
			fetch: echoExchange,
			createClient: bootstrapClient(code),
		});

		const own = defaultLocalPrincipalKey("claude-code");
		expect(own).toStartWith("claude-code-local");
		expect(claude.profile.key).toBe(own);
		expect(child.profile.key).toBe(own);
		expect(Object.keys(child.profile.sessions).sort()).toEqual([
			lead,
			subagent,
		]);
		expect(
			code
				.filter((source) =>
					source.includes("external.create_external_agent_principal"),
				)
				.map((source) => /"key":"([^"]+)"/.exec(source)?.[1]),
		).toEqual(["codex-gtm-01a0f212", own]);
		// The Codex principal and its sessions are untouched.
		expect(readExternalAgentProfile("connect")?.key).toBe(codex.profile.key);
		expect(Object.keys(readExternalAgentProfile("connect")!.sessions)).toEqual([
			"codex:01a0eee2-147e-7493-9c14-e11a4d6d598d",
		]);
		// Status and the workspace binding guard resolve the Claude session's own slot.
		expect(externalAgentStatus("connect").key).toBe(own);
		expect(externalAgentSessionWorkspaces(subagent)).toEqual(["connect"]);
	});

	test("a Claude session an older CLI stored under a Codex principal never acts as it", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		const code: string[] = [];
		const notices: string[] = [];
		const session = "claude-code:3a7952ab-c045-4521-830c-be30b0b69c03";
		process.env.TEDIX_AGENT_SESSION = "codex:01a0eee2";
		const codex = await startExternalAgentSession({
			...owner,
			harness: "codex",
			agentKey: "codex-gtm-01a0f212",
			fetch: echoExchange,
			createClient: bootstrapClient(code),
		});
		// An older CLI stored this Claude session under the Codex principal.
		writeExternalAgentProfile("connect", {
			...codex.profile,
			sessions: {
				[session]: { ...codex.session, externalSessionKey: session },
			},
		});
		process.env.TEDIX_AGENT_SESSION = session;
		const started = await startExternalAgentSession({
			...owner,
			harness: "claude-code",
			fetch: echoExchange,
			createClient: bootstrapClient(code),
			notice: (message) => notices.push(message),
		});
		const own = defaultLocalPrincipalKey("claude-code");
		const successor = resolveAgentSession()!.session;
		expect(successor).toMatch(
			/^claude-code:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(successor).not.toBe(session);
		expect(started.profile.key).toBe(own);
		expect(started.session.externalSessionKey).toBe(successor);
		expect(notices).toEqual([]);
		// Every later call resolves the successor key and the Claude principal.
		expect(resolveAgentSession()?.session).toBe(successor);
		expect(externalAgentProfileSlot("connect", session)).toBe("connect#claude");
		expect(externalAgentStatus("connect").key).toBe(own);
		// The Codex principal keeps its stored session; nothing resolves to it.
		expect(
			Object.keys(readExternalAgentProfile("connect")!.sessions),
		).toContain(session);
		delete process.env.TEDIX_AGENT_SESSION;
		delete process.env.CODEX_SESSION_ID;
		delete process.env.CODEX_THREAD_ID;
		process.env.CLAUDE_CODE_SESSION_ID = session.slice("claude-code:".length);
		expect(resolveAgentSession()?.session).toBe(successor);
		expect(externalAgentStatus("connect").key).toBe(own);
	});

	test("a runner keeps its principal and enrollment request when the DNS hostname changes", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
		dirs.push(configDir);
		process.env.TEDIX_CONFIG_DIR = configDir;
		process.env.TEDIX_AGENT_SESSION = "codex:before-network-change";
		const host = spyOn(os, "hostname").mockReturnValue("studio.local");
		const approvalId = "88fe93d1-eba1-4f72-bf95-36842a9693b7";
		let approved = false;
		let requests = 0;
		const start = () =>
			startExternalAgentSession({
				...owner,
				workspaceCredential: { ...owner.workspaceCredential, org: "org_other" },
				mcpUrl: "https://connect.mcp.tedix.dev/mcp",
				organization: "tedix",
				harness: "codex",
				fetch: echoExchange,
				createClient: ({ headers }) => ({
					runCode: async (source: string) => {
						expect(headers["X-Tedix-Organization"]).toBe("tedix");
						const args = JSON.parse(
							/create_external_agent_principal\((.*)\)$/s.exec(source)![1]!,
						);
						expect(args.organizationId).toBe(ORG);
						expect(args.displayName).toEndWith("@studio.local)");
						expect(args.metadata.machineName).toBe("studio");
						if (!args._meta) requests++;
						else
							expect(args._meta["com.tedix/approvalRequestId"]).toBe(
								approvalId,
							);
						if (approved && args._meta) return principalResult();
						throw new Error(
							`Human approval required. Request ${approvalId} (pending): https://os.example/work/approvals#${approvalId}. Decide in Tedix OS, then retry the identical call with _meta {"com.tedix/approvalRequestId":"${approvalId}"}. No side effect was executed.`,
						);
					},
					close: async () => {},
				}),
			});
		try {
			await expect(start()).rejects.toThrow('in organization "tedix"');
			const key = defaultLocalPrincipalKey();
			expect(key).toMatch(/^local-[0-9a-f]{32}$/);
			expect(readBootstrapApproval("connect")?.input.key).toBe(key);

			host.mockReturnValue("machine.gateway.example");
			host.mockClear();
			process.env.TEDIX_AGENT_SESSION = "codex:after-network-change";
			expect(defaultLocalPrincipalKey()).toBe(key);
			approved = true;
			const enrolled = await start();
			expect(host).toHaveBeenCalled();
			expect(enrolled.profile.key).toBe(key);
			expect(enrolled.profile.displayName).toEndWith("@studio.local)");

			process.env.TEDIX_AGENT_SESSION = "codex:next-run";
			const next = await start();
			expect(next.profile.principalId).toBe(enrolled.profile.principalId);
			expect(next.profile.key).toBe(key);
			expect(requests).toBe(1);
		} finally {
			host.mockRestore();
		}
	});
});

test("renames an existing profile's principal to the machine and user, keeping its key", async () => {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
	dirs.push(configDir);
	process.env.TEDIX_CONFIG_DIR = configDir;
	// Status resolves the principal of the current harness session.
	process.env.TEDIX_AGENT_SESSION = "codex:rename-check";
	writeExternalAgentProfile("connect", {
		organizationId: ORG,
		principalId: PRINCIPAL,
		key: "codex-gtm-example",
		displayName: "Codex GTM",
		apiKeyId: "22222222-2222-4222-8222-222222222222",
		rawApiKey: "sk_external_secret",
		scopes: ["mcp:work.read"],
		mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
		createdAt: "2026-07-22T00:00:00.000Z",
		sessions: {},
	});
	const code: string[] = [];
	const expected = `Local coding agents (${os.userInfo().username}@${os.hostname()})`;

	const renamed = await renameExternalAgentPrincipal({
		workspace: "connect",
		oauthBearer: "owner-token",
		createClient: () => ({
			runCode: async (source: string) => {
				code.push(source);
				return {
					result: {
						id: PRINCIPAL,
						key: "codex-gtm-example",
						displayName: expected,
					},
				};
			},
			close: async () => {},
		}),
	});

	expect(renamed).toEqual({
		key: "codex-gtm-example",
		displayName: expected,
		previous: "Codex GTM",
	});
	expect(code).toHaveLength(1);
	expect(code[0]).toContain("external.rename_external_agent_principal");
	expect(code[0]).toContain(`"principalId":"${PRINCIPAL}"`);
	expect(code[0]).toContain(`"organizationId":"${ORG}"`);
	expect(externalAgentStatus("connect")).toMatchObject({
		key: "codex-gtm-example",
		displayName: expected,
	});
});

test("points an unconfirmed agent-named profile to agent rename, and stays quiet otherwise", async () => {
	const machine = `Local coding agents (${os.userInfo().username}@${os.hostname()})`;
	expect(renameNotice("connect", { displayName: "Codex GTM" })).toBe(
		'Notice: every agent session on workspace "connect" appears as "Codex GTM". Name it for this machine with: tedix -w connect agent rename',
	);
	expect(renameNotice("connect", { displayName: machine })).toBeUndefined();
	expect(
		renameNotice("connect", {
			displayName: "Ada's review bots",
			displayNameConfirmedAt: "2026-10-08T00:00:00.000Z",
		}),
	).toBeUndefined();

	const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
	dirs.push(configDir);
	process.env.TEDIX_CONFIG_DIR = configDir;
	process.env.TEDIX_AGENT_SESSION = "codex:session-1";
	writeExternalAgentProfile("connect", {
		organizationId: ORG,
		principalId: PRINCIPAL,
		key: "codex-gtm-example",
		displayName: "Codex GTM",
		apiKeyId: "22222222-2222-4222-8222-222222222222",
		rawApiKey: "sk_external_secret",
		scopes: ["mcp:work.read"],
		mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
		createdAt: "2026-07-22T00:00:00.000Z",
		sessions: {},
	});
	const notices: string[] = [];
	await startExternalAgentSession({
		workspace: "connect",
		mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
		harness: "codex",
		harnessVersion: "1.2.3",
		modelProvider: "openai",
		modelId: "gpt-5.6",
		modelVersion: "2026-07-22",
		fetch: m2mFetch(),
		notice: (message) => notices.push(message),
	});
	expect(notices).toEqual([
		expect.stringContaining("tedix -w connect agent rename"),
	]);

	// Renaming confirms the name, so the next start is quiet.
	await renameExternalAgentPrincipal({
		workspace: "connect",
		oauthBearer: "owner-token",
		displayName: "Ada's review bots",
		createClient: () => ({
			runCode: async () => ({
				result: { id: PRINCIPAL, displayName: "Ada's review bots" },
			}),
			close: async () => {},
		}),
	});
	notices.length = 0;
	await startExternalAgentSession({
		workspace: "connect",
		mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
		harness: "codex",
		harnessVersion: "1.2.3",
		modelProvider: "openai",
		modelId: "gpt-5.6",
		modelVersion: "2026-07-22",
		fetch: m2mFetch(),
		notice: (message) => notices.push(message),
	});
	expect(notices).toEqual([]);
});

test("keeps hostile external-agent display names inside gateway arguments", async () => {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
	dirs.push(configDir);
	process.env.TEDIX_CONFIG_DIR = configDir;
	process.env.TEDIX_AGENT_SESSION = "codex:escaping-check";
	const displayName =
		'"; throw new Error("escaped"); // ` ${escape()} </script>\u2028\u2029 end';
	writeExternalAgentProfile("sample", {
		organizationId: ORG,
		principalId: PRINCIPAL,
		key: "sample-agent",
		displayName: "Sample",
		apiKeyId: "22222222-2222-4222-8222-222222222222",
		rawApiKey: "sample-key",
		scopes: ["mcp:work.read"],
		mcpUrl: "https://sample.example.test/mcp",
		createdAt: "2026-07-22T00:00:00.000Z",
		sessions: {},
	});
	let calls = 0;
	const renamed = await renameExternalAgentPrincipal({
		workspace: "sample",
		oauthBearer: "sample-token",
		displayName,
		createClient: () => ({
			runCode: async (source: string) => {
				expect(source).not.toContain("</script>");
				expect(source).not.toMatch(/[\u2028\u2029]/);
				return new Function("external", `return (${source})()`)({
					rename_external_agent_principal: (input: unknown) => {
						calls++;
						expect(input).toEqual({
							organizationId: ORG,
							principalId: PRINCIPAL,
							displayName,
						});
						return { displayName };
					},
				});
			},
			close: async () => {},
		}),
	});
	expect(renamed.displayName).toBe(displayName);
	expect(calls).toBe(1);
});

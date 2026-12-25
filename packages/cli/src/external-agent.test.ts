import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	externalAgentStatus,
	finishExternalAgentSession,
} from "./external-agent";
import {
	readCachedAgentAuth,
	resolveExternalAgentAuth,
} from "./external-agent-credentials";
import { callGatewayTool, mintAihClientToken } from "./external-agent-gateway";
import { defaultLocalPrincipalKey } from "./external-agent-local-principal";
import {
	CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE,
	exchangeSession,
	newExchangePhases,
} from "./external-agent-session-exchange";
import {
	enrollExternalAgentPrincipal,
	startExternalAgentSession,
} from "./external-agent-session-start";
import {
	externalAgentSessionWorkspaces,
	readExternalAgentProfile,
	writeExternalAgentProfile,
} from "./external-agent-profile-slots";
import { writeExternalAgentCredential } from "./external-agent-credential-cache";
import { runWorkCommand } from "./cli-work-command";
import { setProcessTableReader } from "./host-ancestry";
import type { CliOptions } from "./shared";
import type { WorkAttemptStore } from "./work-attempt-store";

const ORG = "11111111-1111-4111-8111-111111111111";
const PRINCIPAL = "33333333-3333-4333-8333-333333333333";
const SESSION = "44444444-4444-4444-8444-444444444444";
const dirs: string[] = [];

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

function useConfigDir(sessionKey?: string) {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-external-agent-"));
	dirs.push(configDir);
	process.env.TEDIX_CONFIG_DIR = configDir;
	if (sessionKey) process.env.TEDIX_AGENT_SESSION = sessionKey;
}

/** Records gateway code; principal creation answers or fails as asked. */
function bootstrapClient(code: string[], principalError?: Error) {
	return () => ({
		runCode: async (source: string) => {
			code.push(source);
			if (source.includes("external.create_external_agent_principal")) {
				if (principalError) throw principalError;
				return principalResult();
			}
			return { result: { success: true } };
		},
		close: async () => {},
	});
}

const owner = {
	workspace: "tedix",
	workspaceCredential: { loginId: "owner", org: "org_tedix" },
	mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
	oauthBearer: "owner-token",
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

describe("external-agent identity token errors", () => {
	test.each([429, 503])("advises retrying after HTTP %i", async (status) => {
		await expect(
			mintAihClientToken(
				M2M,
				async () => new Response(null, { status }),
				new AbortController().signal,
			),
		).rejects.toThrow(
			new RegExp(
				`temporarily unavailable \\(${status}\\)\\. Try again later\\.$`,
			),
		);
	});

	test.each([400, 401])(
		"advises re-enrollment after HTTP %i",
		async (status) => {
			await expect(
				mintAihClientToken(
					M2M,
					async () => Response.json({ error: "invalid_client" }, { status }),
					new AbortController().signal,
				),
			).rejects.toThrow(
				/invalid_client.*may have been revoked.*tedix agent start/,
			);
		},
	);

	test("does not advise re-enrollment for malformed success responses", async () => {
		await expect(
			mintAihClientToken(
				M2M,
				async () => new Response("not JSON"),
				new AbortController().signal,
			),
		).rejects.toThrow(/returned no usable access token\. Try again later\.$/);
	});
});

describe("external-agent gateway errors", () => {
	test.each([
		[{ ok: false, error: { message: "denied" } }, "denied"],
		[{ ok: false, error: "denied" }, "denied"],
		[{ ok: false, message: "denied" }, "denied"],
		[
			{ ok: false, error: null, message: null },
			"external.example was rejected",
		],
	])("throws a readable error for %j", async (result, message) => {
		const client = {
			runCode: async () => ({ result }),
			close: async () => {},
		};
		await expect(
			callGatewayTool(client, "external", "example", {}),
		).rejects.toThrow(new Error(message));
	});

	test("bounds the JSON fallback for an HTTP error status", async () => {
		const error = { code: "DENIED", message: 403, details: "x".repeat(1000) };
		const client = {
			runCode: async () => ({ result: { status: 403, error } }),
			close: async () => {},
		};
		await expect(
			callGatewayTool(client, "external", "example", {}),
		).rejects.toThrow(new Error(JSON.stringify(error).slice(0, 400)));
	});
});

describe("external-agent CLI session", () => {
	test("settles an unfinished attempt before ending a session", async () => {
		useConfigDir("codex:session-1");
		const workItemId = "55555555-5555-4555-8555-555555555555";
		const attemptId = "66666666-6666-4666-8666-666666666666";
		writeExternalAgentProfile("tedix", {
			organizationId: ORG,
			principalId: PRINCIPAL,
			key: "codex-ada",
			displayName: "Ada Codex",
			aihClient: M2M,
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
			"work.settle_work_attempt",
			"external.end_external_agent_session",
		]);
		expect(sources[1]).toContain(`"id":"${workItemId}"`);
		expect(sources[1]).toContain(`"attemptId":"${attemptId}"`);
		expect(sources[1]).toContain('"outcome":"cancelled"');
		expect(removed).toEqual([attemptId]);
		expect(externalAgentStatus("tedix").currentSession).toBeNull();
	});

	test("stores nothing and issues no API key when principal creation fails", async () => {
		useConfigDir("session-1");
		const code: string[] = [];
		await expect(
			startExternalAgentSession({
				...owner,
				agentKey: "codex-ada",
				createClient: bootstrapClient(code, new Error("principal failed")),
			}),
		).rejects.toThrow("principal failed");
		expect(code.some((source) => source.includes("api_key"))).toBe(false);
		expect(readExternalAgentProfile("tedix")).toBeNull();
	});

	test("rejects a scope outside the external-agent allowlist", async () => {
		useConfigDir("session-1");
		await expect(
			startExternalAgentSession({
				...owner,
				agentKey: "codex-invalid",
				scopes: ["work:accept"],
				fetch: m2mFetch(),
				createClient: bootstrapClient([]),
			}),
		).rejects.toThrow("Unsupported external-agent scope: work:accept");
	});

	test("refuses to enroll Work access without the catalog read", async () => {
		useConfigDir("session-1");
		const code: string[] = [];

		await expect(
			startExternalAgentSession({
				...owner,
				agentKey: "codex-work-only",
				scopes: ["mcp:work.read", "mcp:work.write"],
				fetch: m2mFetch(),
				createClient: bootstrapClient(code),
			}),
		).rejects.toThrow("Add mcp:catalog.read to --agent-scopes");
		expect(
			code.some((source) => source.includes("create_external_agent_principal")),
		).toBe(false);
		expect(readExternalAgentProfile("tedix")).toBeNull();
	});

	test("a Work-only principal is told what is missing before any Work call", async () => {
		const calls: string[] = [];
		const run = runWorkCommand(
			{
				callTool: async (name: string) => {
					calls.push(name);
					return {};
				},
			} as never,
			{ prompt: `start ${SESSION}`, conversationId: "c" } as CliOptions,
			{ enabled: false },
			"connect",
			"connect",
			{
				headers: {},
				scopes: ["mcp:work.read", "mcp:work.write"],
				source: `external-agent:opencode-local:${SESSION}`,
			},
			false,
			new AbortController().signal,
		);

		await expect(run).rejects.toThrow("tedix -w connect agent repair");
		expect(calls).toEqual([]);
	});
});

describe("one profile shared by parallel harness sessions", () => {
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

	const profile = {
		organizationId: ORG,
		principalId: PRINCIPAL,
		key: "local-agent",
		displayName: "Local agent",
		aihClient: M2M,
		scopes: ["mcp:work.read"],
		mcpUrl: owner.mcpUrl,
		createdAt: new Date().toISOString(),
		sessions: {},
	};
	const session = {
		externalSessionKey: "codex:session-1",
		harness: "codex",
		harnessVersion: "1.2.3",
		modelProvider: "openai",
		modelId: "gpt-5.6",
		modelVersion: "2026-07-22",
	};

	test("both org selectors reject conflicting OpenCode credentials until an owner enrolls a successor", async () => {
		useConfigDir("opencode:new");
		const old = {
			...profile,
			key: "opencode-local",
			sessions: {
				"opencode:active": {
					...session,
					harness: "opencode",
					externalSessionKey: "opencode:active",
					id: SESSION,
					startedAt: new Date().toISOString(),
				},
			},
		};
		writeExternalAgentProfile("connect", old);
		const original = readExternalAgentProfile("connect")!;
		writeExternalAgentCredential(
			"connect",
			original,
			original.sessions["opencode:active"]!,
			"original-session-token",
			Date.now() + 60_000,
		);
		writeExternalAgentProfile("connect@org_tedix", {
			...old,
			organizationAliases: ["org_tedix"],
			scopes: [...old.scopes, "mcp:catalog.read"],
			sessions: {},
		});
		const options = {
			...owner,
			workspace: "connect",
			organization: "org_tedix",
			harness: "opencode",
			repair: true,
			scopes: ["mcp:work.read", "mcp:catalog.read"],
		};
		await expect(
			enrollExternalAgentPrincipal({
				...options,
				createClient: bootstrapClient(
					[],
					new Error(`Human approval required. Request ${SESSION} (pending).`),
				),
			}),
		).rejects.toThrow(SESSION);
		for (const org of [undefined, "org_tedix"])
			expect(() => externalAgentStatus("connect", org)).toThrow(
				"Conflicting external-agent enrollments",
			);
		const calls: string[] = [];
		const repaired = await enrollExternalAgentPrincipal({
			...options,
			createClient: bootstrapClient(calls),
		});
		expect(calls.join(" ")).toContain(SESSION);
		expect(repaired.profile.key).toMatch(/^opencode-work-/);
		for (const org of [undefined, "org_tedix"])
			expect(externalAgentStatus("connect", org)).toMatchObject({
				key: repaired.profile.key,
				scopes: options.scopes,
			});
		process.env.TEDIX_AGENT_SESSION = "opencode:active";
		for (const org of [undefined, "org_tedix"]) {
			expect(externalAgentStatus("connect", org)).toMatchObject({
				key: old.key,
				scopes: old.scopes,
				currentSession: { id: SESSION },
			});
			expect(
				readCachedAgentAuth({
					workspace: "connect",
					organization: org,
					selector: old.key,
				}).token,
			).toBe("original-session-token");
		}
	});

	test("registers and authenticates a fresh Tedi lane using the existing Tedi enrollment", async () => {
		const previousKey = "tedi:previous-run";
		const laneKey = "tedi:new-run";
		useConfigDir(laneKey);
		const registeredProfile = {
			...profile,
			key: "codex-workstation",
			sessions: {
				[previousKey]: {
					...session,
					id: SESSION,
					externalSessionKey: previousKey,
					harness: "tedi",
					startedAt: new Date().toISOString(),
				},
			},
		};
		writeExternalAgentProfile("connect", registeredProfile);
		writeExternalAgentProfile("connect@machine", {
			...profile,
			key: "opencode-machine",
		});
		writeExternalAgentProfile("connect@principal-other", {
			...registeredProfile,
			organizationId: "22222222-2222-4222-8222-222222222222",
			key: "other-org",
		});
		const target = { workspace: "connect", organization: ORG };
		expect(externalAgentStatus("connect", ORG, "tedi")).toMatchObject({
			key: registeredProfile.key,
			currentSession: null,
		});

		const started = await startExternalAgentSession({
			...target,
			mcpUrl: owner.mcpUrl,
			harness: "tedi",
			harnessVersion: owner.harnessVersion,
			modelProvider: owner.modelProvider,
			modelId: owner.modelId,
			fetch: m2mFetch(echoExchange),
		});
		const auth = await resolveExternalAgentAuth({
			...target,
			sessionKey: laneKey,
			selector: started.profile.key,
			fetch: () => {
				throw new Error("Admission unexpectedly re-exchanged the credential");
			},
		});
		expect(auth.source).toBe(
			`external-agent:${registeredProfile.key}:${started.session.id}`,
		);
		expect(readExternalAgentProfile("connect")?.sessions[previousKey]?.id).toBe(
			SESSION,
		);
	});

	test("a Tedi lane without earlier sessions uses the workspace enrollment", () => {
		useConfigDir("tedi:new-run");
		writeExternalAgentProfile("connect@machine", {
			...profile,
			key: "opencode-machine",
			sessions: {},
		});
		writeExternalAgentProfile("connect", {
			...profile,
			key: "codex-workstation",
			sessions: {},
		});
		expect(externalAgentStatus("connect", ORG, "tedi")).toMatchObject({
			key: "codex-workstation",
		});
	});

	test("aborts the pending exchange during a 503 backoff", async () => {
		useConfigDir();
		const phases = newExchangePhases();
		const adopted =
			Promise.withResolvers<Awaited<ReturnType<typeof exchangeSession>>>();
		let abortedAt = Infinity;
		let statusAtAbort: number | undefined;

		await expect(
			exchangeSession(
				profile,
				session,
				{
					sessionExchangeTimeoutMs: 100,
					lateIssuanceMs: 100,
					phases,
					fetch: m2mFetch(async (_url, init) => {
						init?.signal?.addEventListener(
							"abort",
							() => {
								abortedAt = performance.now();
								statusAtAbort = phases.lastStatus;
							},
							{ once: true },
						);
						return Response.json(
							{ code: "session_backend_unavailable" },
							{ status: 503 },
						);
					}),
				},
				adopted.resolve,
			),
		).rejects.toThrow(CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE);

		// The caller's timeout alone doesn't prove the retry timer stopped.
		await expect(adopted.promise).rejects.toHaveProperty("name", "AbortError");
		const abortLatency = performance.now() - abortedAt;
		expect(statusAtAbort).toBe(503);
		expect(phases.requests).toBe(1);
		expect(abortLatency).toBeLessThan(100);
	});

	test("a shared principal cools down both exchanges and retries the same session", async () => {
		useConfigDir();
		const start = performance.now();
		const nextMinute = Math.ceil(Date.now() / 60_000) * 60_000;
		const clock = spyOn(Date, "now").mockImplementation(
			() => nextMinute - 3_000 + Math.floor(performance.now() - start),
		);
		const jitter = spyOn(Math, "random").mockReturnValue(0);
		const refusal = Promise.withResolvers<void>();
		const sent: { key: string; at: number; body: string }[] = [];
		const options = {
			sessionExchangeTimeoutMs: 15_000,
			fetch: m2mFetch(async (url, init) => {
				const body = String(init?.body);
				const key = JSON.parse(body).externalSessionKey;
				sent.push({ key, at: Date.now(), body });
				if (sent.length === 1) setImmediate(refusal.resolve);
				return sent.length === 1
					? Response.json({ code: "exchange_rate_limited" }, { status: 429 })
					: echoExchange(url, init);
			}),
		};
		try {
			const first = exchangeSession(profile, session, options);
			// The refusal applies to callers arriving after the first response.
			await refusal.promise;
			await Promise.all([
				first,
				exchangeSession(
					profile,
					{ ...session, externalSessionKey: "codex:session-2" },
					options,
				),
			]);
			expect(sent).toHaveLength(3);
			expect(sent[1]!.at).toBeGreaterThanOrEqual(nextMinute + 250);
			expect(sent[2]!.at).toBeGreaterThanOrEqual(nextMinute + 250);
			expect(
				sent.filter(({ key }) => key === sent[0]!.key).map(({ body }) => body),
			).toEqual([sent[0]!.body, sent[0]!.body]);
		} finally {
			clock.mockRestore();
			jitter.mockRestore();
		}
	}, 12_000);

	test("a principal named for another harness is never handed to Claude Code", async () => {
		useConfigDir("codex:01a0eee2-147e-7493-9c14-e11a4d6d598d");
		const code: string[] = [];
		const connect = { ...owner, workspace: "connect" } as const;

		const codex = await startExternalAgentSession({
			...connect,
			agentKey: "codex-gtm-01a0f212",
			displayName: "Codex GTM",
			fetch: m2mFetch(echoExchange),
			createClient: bootstrapClient(code),
		});
		const admissionAuth = await resolveExternalAgentAuth({
			workspace: "connect",
			organization: ORG,
			sessionKey: codex.session.externalSessionKey,
			selector: codex.profile.key,
			fetch: () => {
				throw new Error("Admission unexpectedly re-exchanged the credential");
			},
		});
		expect(admissionAuth.headers.Authorization).toBe(
			"Bearer short-lived-mcp-token",
		);

		const lead = "claude-code:3a7952ab-c045-4521-830c-be30b0b69c03";
		const subagent = "claude-code:4b8a63bc-d156-4f9a-9d3b-f41e2c0d1a77";
		process.env.TEDIX_AGENT_SESSION = lead;
		const claude = await startExternalAgentSession({
			...connect,
			harness: "claude-code",
			fetch: m2mFetch(echoExchange),
			createClient: bootstrapClient(code),
		});
		process.env.TEDIX_AGENT_SESSION = subagent;
		const child = await startExternalAgentSession({
			...connect,
			harness: "claude-code",
			fetch: m2mFetch(echoExchange),
			createClient: bootstrapClient(code),
		});

		const own = defaultLocalPrincipalKey();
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
	}, 10_000);
});

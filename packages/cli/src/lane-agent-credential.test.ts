import {
	afterEach,
	describe,
	expect,
	setSystemTime,
	spyOn,
	test,
} from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialDirectory } from "./credential-store";
import {
	resolveExternalAgentAuth,
	writeLaneExternalAgentCredential,
} from "./external-agent-credentials";
import {
	ExchangeSlotUnavailableError,
	pacedExternalAgentExchange,
} from "./external-agent-exchange-pacing";
import {
	cacheExchangedCredential,
	CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE,
} from "./external-agent-session-exchange";
import { laneCredentialRenewal } from "./lane-credential-renewal";
import {
	markLaneRenewalAttempt,
	readExternalAgentCredentialEntry,
	readExternalAgentProfile,
	writeExternalAgentCredential,
	writeExternalAgentProfile,
} from "./external-agent-profile-slots";

const dirs: string[] = [];
const saved = {
	config: process.env.TEDIX_CONFIG_DIR,
	lane: process.env.TEDIX_LANE_AGENT_STORE,
	session: process.env.TEDIX_AGENT_SESSION,
	external: process.env.TEDIX_EXTERNAL_AGENT,
};

afterEach(() => {
	setSystemTime();
	for (const [key, value] of [
		["TEDIX_CONFIG_DIR", saved.config],
		["TEDIX_LANE_AGENT_STORE", saved.lane],
		["TEDIX_AGENT_SESSION", saved.session],
		["TEDIX_EXTERNAL_AGENT", saved.external],
	] as const)
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	for (const dir of dirs.splice(0)) {
		chmodSync(dir, 0o700);
		rmSync(dir, { recursive: true, force: true });
	}
});

const sessionKey = "devin:lane-session-1";
const profile = {
	organizationId: "org-id",
	principalId: "principal-id",
	key: "devin-local-ada",
	displayName: "Ada Devin",
	aihClient: {
		clientId: "host-client",
		clientSecret: "sk_host_secret_never_in_lane",
		tokenUrl: "https://auth.example.test/token",
		resource: "https://tedix-unified.mcp.tedix.dev/mcp",
	},
	scopes: ["mcp:work.read"],
	mcpUrl: "https://tedix-unified.mcp.tedix.dev/mcp",
	createdAt: "2026-11-14T00:00:00.000Z",
	sessions: {
		[sessionKey]: {
			id: "session-id",
			externalSessionKey: sessionKey,
			harness: "devin",
			harnessVersion: "1.0.0",
			modelProvider: "devin",
			modelId: "swe-1.5",
			modelVersion: "unpinned",
			startedAt: new Date().toISOString(),
		},
	},
};

function temp() {
	const dir = mkdtempSync(join(tmpdir(), "tedix-lane-agent-"));
	dirs.push(dir);
	return dir;
}

describe("lane credential handoff", () => {
	test("a 30-second exchanged credential is cached for 15 seconds before renewal", () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		writeExternalAgentProfile("connect", profile);
		const stored = readExternalAgentProfile("connect")!;
		const session = stored.sessions[sessionKey]!;
		const requestedAt = Date.now();
		cacheExchangedCredential(
			"connect",
			stored,
			session,
			{
				session: {
					...session,
					organizationId: profile.organizationId,
					principalId: profile.principalId,
					identitySource: "explicit",
					status: "active",
					creditEligible: true,
					lastSeenAt: session.startedAt,
					endedAt: null,
					metadata: {},
				},
				credential: {
					accessToken: "short-lived-token",
					clientRecordId: "client-record-id",
					expiresIn: 30,
					mcpServerUrl: profile.mcpUrl,
				},
			},
			requestedAt,
		);
		expect(
			readExternalAgentCredentialEntry("connect", stored, session),
		).toMatchObject({
			expiresAt: requestedAt + 15_000,
			validUntil: requestedAt + 30_000,
		});
	});

	test("an exchange that times out or is cancelled leaves its send time for the next caller", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const signal = new AbortController().signal;
		const send = async () => ({ result: "sent" });
		expect(await pacedExternalAgentExchange(profile, signal, send)).toBe(
			"sent",
		);
		await expect(
			pacedExternalAgentExchange(profile, signal, send, Date.now() + 1_000),
		).rejects.toBeInstanceOf(ExchangeSlotUnavailableError);
		const cancelled = new AbortController();
		const cancelledSend = pacedExternalAgentExchange(
			profile,
			cancelled.signal,
			async () => {
				throw new Error("cancelled caller sent a request");
			},
		);
		cancelled.abort();
		await expect(cancelledSend).rejects.toHaveProperty("name", "AbortError");
		// A reservation left by the cancelled caller would push this one out by 2.2 s.
		expect(
			await pacedExternalAgentExchange(
				profile,
				signal,
				send,
				Date.now() + 3_500,
			),
		).toBe("sent");
	});

	test("an exchange retry timestamp cannot queue the next caller beyond 15 minutes", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const now = Date.now();
		setSystemTime(new Date(now));
		const signal = new AbortController().signal;
		await pacedExternalAgentExchange(profile, signal, async () => ({
			result: "rate limited",
			retryAt: now + 1e12,
		}));
		const send = async () => ({ result: "sent" });
		const capMs = 15 * 60_000;
		await expect(
			pacedExternalAgentExchange(profile, signal, send, now),
		).rejects.toMatchObject({ queuedMs: capMs });

		setSystemTime(new Date(now + capMs));
		expect(
			await pacedExternalAgentExchange(profile, signal, send, now + capMs),
		).toBe("sent");
	});

	test("exchange pacing ignores stored timestamps beyond 15 minutes", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const now = Date.now();
		setSystemTime(new Date(now));
		const signal = new AbortController().signal;
		const send = async () => ({ result: "sent" });
		await pacedExternalAgentExchange(profile, signal, send);
		const locks = join(credentialDirectory(), "locks");
		const [exchangeDirectory] = readdirSync(locks);
		for (const name of ["next-at", "cooldown-until", "sent-at"]) {
			writeFileSync(
				join(locks, exchangeDirectory!, name),
				String(now + 15 * 60_000 + 1),
			);
		}
		expect(await pacedExternalAgentExchange(profile, signal, send, now)).toBe(
			"sent",
		);
	});

	test("waiters that wake together after a stall still send one slot apart", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const signal = new AbortController().signal;
		const sentAt: number[] = [];
		const send = async () => ({ result: sentAt.push(Date.now()) });
		const callers = [1, 2, 3].map((caller) =>
			pacedExternalAgentExchange(profile, signal, async () => {
				expect(sentAt).toHaveLength(caller - 1);
				return send();
			}),
		);
		await new Promise((resolve) => setTimeout(resolve, 50));
		// Block the event loop past both remaining slots, as a busy runner does.
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000);
		await Promise.all(callers);
		expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(2_200);
		expect(sentAt[2]! - sentAt[1]!).toBeGreaterThanOrEqual(2_200);
	}, 15_000);

	test("ten peers renew while one exchange stalls, then the quiet run retries independently", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const started = Promise.withResolvers<void>();
		const stalled = Promise.withResolvers<never>();
		const errors: unknown[] = [];
		let writes = 0;
		const renewal = laneCredentialRenewal(
			async () => {
				if (++writes === 2)
					return pacedExternalAgentExchange<never>(
						profile,
						new AbortController().signal,
						() => {
							started.resolve();
							return stalled.promise;
						},
					);
				return {
					expiresAt: Date.now() + 240_000,
					usableUntil: Date.now() + 255_000,
				};
			},
			() => true,
			(error) => errors.push(error),
		);
		await renewal.ensure();
		// A five-minute credential renews no earlier than 165 s after issue.
		setSystemTime(new Date(Date.now() + 160_000));
		renewal.tick();
		expect(writes).toBe(1);
		setSystemTime(new Date(Date.now() + 35_000));
		const slow = renewal.tick();
		await started.promise;
		try {
			const signal = new AbortController().signal;
			// Advance through the principal's slots without waiting on the network.
			for (let run = 1; run <= 10; run++) {
				setSystemTime(new Date(Date.now() + 2_500));
				renewal.tick();
				expect(
					await pacedExternalAgentExchange(profile, signal, async () => ({
						result: run,
					})),
				).toBe(run);
			}
		} finally {
			stalled.reject(new Error(CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE));
			await slow;
		}
		await renewal.ensure();
		expect(errors).toHaveLength(1);
		expect(writes).toBe(2);
		setSystemTime(new Date(Date.now() + 10_000));
		await renewal.tick();
		expect(writes).toBe(3);
	});

	test("auth and lane handoff select the admitted principal from two bindings", async () => {
		const host = temp();
		const lane = join(temp(), "tedix-agent");
		process.env.TEDIX_CONFIG_DIR = host;
		writeExternalAgentProfile("connect", profile);
		writeExternalAgentProfile("connect", {
			...profile,
			sessions: {
				"devin:other-session": {
					...profile.sessions[sessionKey]!,
					id: "other",
					externalSessionKey: "devin:other-session",
				},
			},
		});
		const stored = readExternalAgentProfile("connect")!;
		writeExternalAgentProfile("connect@principal-other", {
			...profile,
			principalId: "other-principal",
			key: "local-other",
			sessions: {
				[sessionKey]: { ...profile.sessions[sessionKey]!, id: "other-binding" },
			},
		});
		writeExternalAgentCredential(
			"connect",
			stored,
			stored.sessions[sessionKey]!,
			"lane-session-token",
			Date.now() + 200_000,
			{ validUntil: Date.now() + 480_000 },
		);
		const authOptions = {
			workspace: "connect",
			organization: profile.organizationId,
			sessionKey,
			fetch: () => {
				throw new Error("a fresh cache needs no exchange");
			},
		};
		const hostAuth = await resolveExternalAgentAuth({
			...authOptions,
			selector: profile.key,
		});
		expect(hostAuth.source).toBe("external-agent:devin-local-ada:session-id");
		expect(hostAuth.headers).toEqual({
			Authorization: "Bearer lane-session-token",
		});
		for (const selector of ["1", "unknown-principal"]) {
			await expect(
				resolveExternalAgentAuth({ ...authOptions, selector }),
			).rejects.toThrow("ambiguous principal bindings");
		}

		const result = await writeLaneExternalAgentCredential({
			...authOptions,
			principalKey: profile.key,
			storeDir: lane,
		});
		expect(result.principalKey).toBe("devin-local-ada");
		expect(existsSync(join(host, "external-agent-credentials.json"))).toBe(
			false,
		);
		expect(existsSync(join(lane, "external-agent-credentials.json"))).toBe(
			false,
		);
		const written = readFileSync(join(lane, "external-agents.json"), "utf8");
		expect(written).not.toContain("sk_host_secret_never_in_lane");
		expect(written).not.toContain("devin:other-session");

		// Inside the lane the host store is unreachable; only the lane store is read.
		chmodSync(join(host, "external-agents.json"), 0o000);
		process.env.TEDIX_LANE_AGENT_STORE = lane;
		process.env.TEDIX_AGENT_SESSION = sessionKey;
		// A missed renewal must not disable Work and push while the token is valid.
		const now = Date.now();
		setSystemTime(new Date(now + 300_000));
		const auth = await resolveExternalAgentAuth({
			workspace: "connect",
			selector: "devin-local-ada",
			fetch: () => {
				throw new Error("the lane never exchanges");
			},
		});
		expect(auth.headers).toEqual({
			Authorization: "Bearer lane-session-token",
		});
		// A lane reaches Connect by exchanging its own credential, not the owner's.
		const connect = "https://connect.mcp.tedix.dev/mcp";
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		const connectAuth = await resolveExternalAgentAuth({
			workspace: "connect",
			selector: "devin-local-ada",
			targetUrl: connect,
			fetch: async (input, init) => {
				requests.push({ url: String(input), init });
				return Response.json(
					{
						accessToken: "connect-session-token",
						clientRecordId: "session:connect",
						expiresIn: 60,
						mcpServerUrl: connect,
					},
					{ status: 201 },
				);
			},
		});
		expect(connectAuth.mcpUrl).toBe(connect);
		expect(connectAuth.headers).toEqual({
			Authorization: "Bearer connect-session-token",
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url).toBe(
			"https://connect.mcp.tedix.dev/external-agents/credential",
		);
		expect(new Headers(requests[0]!.init?.headers).get("Authorization")).toBe(
			"Bearer lane-session-token",
		);
		setSystemTime(new Date(now + 470_000));
		await expect(auth.credentialProvider!()).rejects.toThrow(
			"credential expired",
		);
		// A dispatcher still trying to renew keeps a live lane waiting, not ended.
		setSystemTime(new Date(now + 800_000));
		markLaneRenewalAttempt(lane, now + 700_000);
		await expect(auth.credentialProvider!()).rejects.toThrow(
			"credential expired",
		);
		// Unrenewed and untried for minutes, the run was stopped; the push gate stops waiting.
		setSystemTime(new Date(now + 1_100_000));
		await expect(auth.credentialProvider!()).rejects.toThrow(
			"This lane's run has ended",
		);
		chmodSync(join(host, "external-agents.json"), 0o600);
	});

	test("a heartbeat reuses a credential past renewal while the gateway still honors it", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		writeExternalAgentProfile("connect", profile);
		const stored = readExternalAgentProfile("connect")!;
		writeExternalAgentCredential(
			"connect",
			stored,
			stored.sessions[sessionKey]!,
			"still-valid-token",
			Date.now() - 1,
			{ validUntil: Date.now() + 200_000 },
		);
		const exchanged: string[] = [];
		const options = {
			workspace: "connect",
			sessionKey,
			selector: "devin-local-ada",
			fetch: (input: string | URL | Request) => {
				exchanged.push(String(input));
				throw new Error("exchange attempted");
			},
		};

		const auth = await resolveExternalAgentAuth({
			...options,
			reuseValidCredentialForMs: 45_000,
		});
		expect(auth.headers).toEqual({ Authorization: "Bearer still-valid-token" });
		expect(exchanged).toEqual([]);
		// Other callers still renew at the renewal point.
		await expect(resolveExternalAgentAuth(options)).rejects.toThrow(
			"exchange attempted",
		);
		await expect(
			resolveExternalAgentAuth({
				...options,
				reuseValidCredentialForMs: 300_000,
			}),
		).rejects.toThrow("exchange attempted");
	});

	test("a waiter adopts the issuance that finished after the first caller timed out", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const ids = {
			organizationId: "11111111-1111-4111-8111-111111111111",
			principalId: "33333333-3333-4333-8333-333333333333",
		};
		const session = {
			...profile.sessions[sessionKey]!,
			id: "44444444-4444-4444-8444-444444444444",
		};
		writeExternalAgentProfile("connect", {
			...profile,
			...ids,
			sessions: { [sessionKey]: session },
		});
		const issued = Promise.withResolvers<void>();
		let exchanges = 0;
		const fetch = async (input: string | URL | Request) => {
			if (String(input) === profile.aihClient.tokenUrl)
				return Response.json({ access_token: "m2m", expires_in: 600 });
			exchanges++;
			// The server answers only after the first caller has given up.
			await issued.promise;
			return Response.json(
				{
					session: {
						...session,
						...ids,
						identitySource: "explicit",
						status: "active",
						creditEligible: true,
						lastSeenAt: session.startedAt,
						endedAt: null,
						metadata: {},
					},
					credential: {
						accessToken: "late-token",
						clientRecordId: "client-record-id",
						expiresIn: 300,
						mcpServerUrl: profile.mcpUrl,
					},
				},
				{ status: 201 },
			);
		};
		const options = {
			workspace: "connect",
			sessionKey,
			selector: profile.key,
			fetch,
			reuseValidCredentialForMs: 45_000,
			lateIssuanceMs: 10_000,
		};
		await expect(
			resolveExternalAgentAuth({ ...options, sessionExchangeTimeoutMs: 200 }),
		).rejects.toThrow(CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE);
		const stderr = spyOn(process.stderr, "write").mockImplementation(
			() => true,
		);
		try {
			const waiter = resolveExternalAgentAuth({
				...options,
				sessionExchangeTimeoutMs: 5_000,
			});
			issued.resolve();
			expect((await waiter).headers).toEqual({
				Authorization: "Bearer late-token",
			});
			const late = stderr.mock.calls
				.map(([line]) => String(line))
				.filter((line) => line.includes('"credential-exchange-late"'))
				.map((line) => JSON.parse(line));
			expect(late).toEqual([
				expect.objectContaining({
					session: sessionKey,
					outcome: "adopted",
					waitedMs: expect.any(Number),
				}),
			]);
		} finally {
			stderr.mockRestore();
		}
		expect(exchanges).toBe(1);
	});
});

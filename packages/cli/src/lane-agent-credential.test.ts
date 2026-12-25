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
	readExternalAgentProfile,
	writeExternalAgentProfile,
} from "./external-agent-profile-slots";
import {
	markLaneRenewalAttempt,
	readExternalAgentCredentialEntry,
	withExternalAgentCredentialLock,
	writeExternalAgentCredential,
} from "./external-agent-credential-cache";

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

function exchangeResponse(
	session: (typeof profile.sessions)[typeof sessionKey],
	ids: { organizationId: string; principalId: string },
	accessToken: string,
	expiresIn: number,
) {
	return {
		session: {
			...session,
			...ids,
			identitySource: "explicit" as const,
			status: "active" as const,
			creditEligible: true,
			lastSeenAt: session.startedAt,
			endedAt: null,
			metadata: {},
		},
		credential: {
			accessToken,
			clientRecordId: "client-record-id",
			expiresIn,
			mcpServerUrl: profile.mcpUrl,
		},
	};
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
			exchangeResponse(session, profile, "short-lived-token", 30),
			requestedAt,
		);
		expect(
			readExternalAgentCredentialEntry("connect", stored, session),
		).toMatchObject({
			expiresAt: requestedAt + 15_000,
			validUntil: requestedAt + 30_000,
		});
	});

	test("a caller that waits or gives up holds no slot, so others still send", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const signal = new AbortController().signal;
		const send = async () => ({ result: "sent" });
		await pacedExternalAgentExchange(profile, signal, async () => ({
			result: "rate limited",
			retryAt: Date.now() + 700,
		}));
		await expect(
			pacedExternalAgentExchange(profile, signal, send, {
				deadline: Date.now() + 100,
			}),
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
		expect(
			await pacedExternalAgentExchange(profile, signal, send, {
				deadline: Date.now() + 3_000,
			}),
		).toBe("sent");
	});

	test("a frozen process that is waiting for a slot does not hold up other processes", async () => {
		const config = temp();
		process.env.TEDIX_CONFIG_DIR = config;
		const signal = new AbortController().signal;
		await pacedExternalAgentExchange(profile, signal, async () => ({
			result: "rate limited",
			retryAt: Date.now() + 2_000,
		}));
		// A second process joins the wait, then its event loop stands still.
		const frozen = Bun.spawn(
			[
				process.execPath,
				"-e",
				`const { pacedExternalAgentExchange } = await import(${JSON.stringify(join(import.meta.dir, "external-agent-exchange-pacing.ts"))});
				void pacedExternalAgentExchange(${JSON.stringify({ organizationId: profile.organizationId, principalId: profile.principalId })}, new AbortController().signal, async () => ({ result: 1 }));
				setTimeout(() => { require("node:fs").writeSync(1, "waiting"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000); }, 100);`,
			],
			{ env: { ...process.env, TEDIX_CONFIG_DIR: config }, stdout: "pipe" },
		);
		try {
			await frozen.stdout.getReader().read();
			expect(
				await pacedExternalAgentExchange(
					profile,
					signal,
					async () => ({ result: "sent" }),
					{ deadline: Date.now() + 5_000 },
				),
			).toBe("sent");
		} finally {
			frozen.kill("SIGKILL");
			await frozen.exited;
		}
	}, 20_000);

	test("a stored cooldown cannot hold a caller beyond 15 minutes", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const now = Date.now();
		setSystemTime(new Date(now));
		const signal = new AbortController().signal;
		await pacedExternalAgentExchange(
			profile,
			signal,
			async () => ({ result: "rate limited", retryAt: now + 1e12 }),
			{ urgent: true },
		);
		const send = async () => ({ result: "sent" });
		const capMs = 15 * 60_000;
		await expect(
			pacedExternalAgentExchange(profile, signal, send, { deadline: now }),
		).rejects.toMatchObject({ queuedMs: capMs });

		// A time past the cap, e.g. from a skewed clock, is ignored.
		const locks = join(credentialDirectory(), "locks");
		const [exchangeDirectory] = readdirSync(locks);
		writeFileSync(
			join(locks, exchangeDirectory!, "cooldown-until"),
			String(now + 1_000 + capMs + 1),
		);
		setSystemTime(new Date(now + 1_000));
		expect(
			await pacedExternalAgentExchange(profile, signal, send, { urgent: true }),
		).toBe("sent");
	});

	test("60 runs that wake together after a stall all send within the API's limit", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const signal = new AbortController().signal;
		const slots: number[] = [];
		// Read the slot the pacer claimed, not the later wall clock: on a busy
		// machine the gap between claiming a slot and calling send varies.
		const send = async () => {
			const locks = join(credentialDirectory(), "locks");
			const [directory] = readdirSync(locks);
			const claimed = readdirSync(join(locks, directory!)).filter((name) =>
				name.startsWith("slot-"),
			);
			return { result: slots.push(Number(claimed.at(-1)!.slice(5))) };
		};
		const callers = Array.from({ length: 60 }, () =>
			pacedExternalAgentExchange(profile, signal, send, { urgent: true }),
		);
		// Block the event loop past many slots, as a busy runner does.
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
		await Promise.all(callers);
		expect(new Set(slots).size).toBe(60);
	}, 60_000);

	test("other traffic leaves every second slot to urgent callers", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		const signal = new AbortController().signal;
		const order: string[] = [];
		const call = (kind: string, urgent: boolean) =>
			pacedExternalAgentExchange(
				profile,
				signal,
				async () => ({ result: order.push(kind) }),
				{ urgent },
			);
		const others = Array.from({ length: 8 }, () => call("other", false));
		await call("heartbeat", true);
		await call("settlement", true);
		// Eight others need 3.5 s of their slots; the urgent two do not wait.
		expect(order.filter((kind) => kind === "other").length).toBeLessThan(6);
		await Promise.all(others);
	}, 20_000);

	test("a heartbeat stops waiting for a stuck process that holds its session's exchange", async () => {
		process.env.TEDIX_CONFIG_DIR = temp();
		writeExternalAgentProfile("connect", profile);
		const stored = readExternalAgentProfile("connect")!;
		const session = stored.sessions[sessionKey]!;
		const release = Promise.withResolvers<void>();
		const deadline = Date.now() + 10_000;
		const holder = withExternalAgentCredentialLock(
			"connect",
			stored,
			session,
			deadline,
			() => release.promise,
		);
		try {
			expect(
				await withExternalAgentCredentialLock(
					"connect",
					stored,
					session,
					deadline,
					async () => "exchanged",
					undefined,
					Date.now() + 100,
				),
			).toBe("exchanged");
		} finally {
			release.resolve();
			await holder;
		}
	});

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
			return Response.json(exchangeResponse(session, ids, "late-token", 300), {
				status: 201,
			});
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
		} finally {
			stderr.mockRestore();
		}
		expect(exchanges).toBe(1);
	});
});

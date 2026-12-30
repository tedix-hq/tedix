import {
	createExecutionContext,
	runInDurableObject,
	SELF,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
	SESSION_BROKER_CALLBACK_PATHS,
	type SessionBrokerIntent,
} from "@tedix/auth/session-broker";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BrokerEnv } from "./env";
import brokerWorker, { OsSessionBroker } from "./index";
import { authorize } from "./authorize";
import type { SessionIntentOwner } from "./intent-owner";
import { startOutboundConnect } from "./outbound-connect";
import type {
	RotateSessionInput,
	SessionRotationOwner,
} from "./rotation-owner";

type IntentStub = DurableObjectStub<SessionIntentOwner>;
type FetchImpl = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response>;

const now = () => Math.floor(Date.now() / 1000);

function sessionStub(label: string) {
	return env.SESSION_ROTATION.getByName(
		`${label}_${crypto.randomUUID().replaceAll("-", "")}`,
	);
}

function stubFetch(impl?: FetchImpl) {
	const mock = vi.fn<FetchImpl>(impl);
	vi.stubGlobal("fetch", mock);
	return mock;
}

async function waitForSecondRotation(stub: ReturnType<typeof sessionStub>) {
	let lookups = 0;
	await runInDurableObject(stub, (instance: SessionRotationOwner) => {
		// Use the lookup only to synchronize arrival while the fetch is gated.
		const inFlight = instance["inFlight"];
		const get = inFlight.get.bind(inFlight);
		vi.spyOn(inFlight, "get").mockImplementation((key) => {
			lookups += 1;
			return get(key);
		});
	});
	return () => vi.waitFor(() => expect(lookups).toBeGreaterThanOrEqual(2));
}

function pendingOperations(stub: ReturnType<typeof sessionStub>) {
	return runInDurableObject(
		stub,
		(instance: SessionRotationOwner) => instance["pendingOperations"],
	);
}

function storedRows(
	stub: ReturnType<typeof sessionStub> | IntentStub,
	sql: string,
) {
	return runInDurableObject(stub, (_instance, state) =>
		state.storage.sql.exec(sql).toArray(),
	);
}

function expectNoSecrets(value: unknown, secrets: string[]) {
	const text = JSON.stringify(value);
	for (const secret of secrets) expect(text).not.toContain(secret);
}

function rotationInput(
	tenantId: string,
	refreshToken = "refresh-old",
): RotateSessionInput {
	return { refreshToken, tenantId, traceId: `trace-${tenantId}` };
}

function selectedSession(sessionToken: string, refreshToken: string): Response {
	return Response.json({ sessionJwt: sessionToken, refreshJwt: refreshToken });
}

function jwt(claims: Record<string, unknown>): string {
	const encode = (value: object) =>
		btoa(JSON.stringify(value))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replace(/=+$/, "");
	return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.signature`;
}

function sessionJwt(sub: string, tenantId: string | null = "org_tedix") {
	return jwt({ ...(tenantId && { dct: tenantId }), exp: now() + 300, sub });
}

function stubSession(
	sub: string,
	refreshToken: string,
	tenantId: string | null,
) {
	const sessionToken = sessionJwt(sub, tenantId);
	const fetchMock = stubFetch(async () =>
		selectedSession(sessionToken, refreshToken),
	);
	return { sessionToken, fetchMock };
}

function newIntentId(): string {
	return crypto.randomUUID().replaceAll("-", "").padEnd(43, "x");
}

async function pendingIntent(overrides: Partial<SessionBrokerIntent> = {}) {
	const intentId = newIntentId();
	const intent: SessionBrokerIntent = {
		callbackPath: SESSION_BROKER_CALLBACK_PATHS.os,
		expiresAt: now() + 60,
		intentId,
		issuedAt: now(),
		operation: "issue_session",
		redirectPath: "/organizations/tedix",
		stateHash: `sha256-${"a".repeat(43)}`,
		surface: "os",
		targetOrigin: "https://tedix.os.tedix.dev",
		tenantId: "org_tedix",
		version: 1,
		...overrides,
	};
	const owner = env.SESSION_INTENTS.getByName(intentId);
	await owner.initialize(intent);
	return { intentId, intent, owner };
}

const outboundIntent = {
	operation: "outbound_connect",
	outboundAppId: "acme-api-staging-oauth",
	redirectPath: "/oauth/callback",
	tenantId: null,
} as const;

function authorizeRequest(
	intentId: string,
	headers: Record<string, string> = {},
	init: RequestInit = {},
	brokerOrigin = "https://auth.tedix.dev",
) {
	return new Request(
		`${brokerOrigin}/tedix/session/authorize?intent=${intentId}`,
		{
			headers: { "Sec-Fetch-Dest": "document", ...headers },
			redirect: "manual",
			...init,
		},
	);
}

async function sendToForm(
	intentId: string,
	brokerEnv: BrokerEnv = env as BrokerEnv,
): Promise<string> {
	const sent = await authorize(authorizeRequest(intentId), brokerEnv);
	expect(sent.headers.get("Location")).toContain("/login?intent=");
	return sent.headers
		.getSetCookie()
		.find((cookie) => cookie.startsWith("TEDIX_SIGN_IN_BROWSER="))!
		.split(";")[0]!;
}

function authorizeIntent(
	intentId: string,
	headers?: Record<string, string>,
	init?: RequestInit,
) {
	return SELF.fetch(authorizeRequest(intentId, headers, init));
}

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	let binary = "";
	for (const byte of new Uint8Array(digest))
		binary += String.fromCharCode(byte);
	return `sha256-${btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

function callbackCode(response: Response): string {
	return new URL(response.headers.get("Location")!).searchParams.get("code")!;
}

async function exchangeCode(
	owner: IntentStub,
	intent: SessionBrokerIntent,
	code: string,
) {
	return owner.exchange(
		{
			code,
			intentId: intent.intentId,
			stateHash: intent.stateHash,
			targetOrigin: intent.targetOrigin,
			tenantId: intent.tenantId,
		},
		"os",
		await sha256(code),
	);
}

function cookieHeader(call: Parameters<FetchImpl>): string | null {
	return new Headers(call[1]?.headers).get("Cookie");
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("worker health", () => {
	const customEnv = {
		...env,
		OS_URL: "https://os.acme.example",
		SESSION_BROKER_URL: "https://auth.acme.example",
		DESCOPE_BASE_URL: "https://auth.acme.example",
	} as BrokerEnv;

	it("routes only its exact installation auth host and reports the release SHA", async () => {
		const own = await brokerWorker.fetch(
			new Request("https://auth.acme.example/tedix/session/health"),
			customEnv,
		);
		expect(own.status).toBe(200);
		expect(await own.json()).toEqual({
			status: "ok",
			deployedSha: "test-release-sha",
		});
		for (const host of ["auth.tedix.dev", "auth.acme.example.evil.test"]) {
			const response = await brokerWorker.fetch(
				new Request(`https://${host}/tedix/session/health`),
				customEnv,
			);
			expect(response.status).toBe(404);
		}
		const split = await brokerWorker.fetch(
			new Request("https://auth.acme.example/tedix/session/health"),
			{ ...customEnv, DESCOPE_BASE_URL: "https://api.descope.com" },
		);
		expect(split.status).toBe(503);
	});

	it("accepts only the configured OS origin for an authentication POST", async () => {
		const intentId = newIntentId();
		const authorizeFrom = (origin: string) =>
			brokerWorker.fetch(
				authorizeRequest(
					intentId,
					{ Origin: origin },
					{
						method: "POST",
						body: new URLSearchParams({ session_token: "dummy" }),
					},
					customEnv.SESSION_BROKER_URL,
				),
				customEnv,
			);
		expect((await authorizeFrom("https://os.tedix.dev")).status).toBe(403);
		expect((await authorizeFrom("https://os.acme.example")).status).toBe(410);
	});
});

describe("SessionRotationOwner", () => {
	it("serializes a second tenant rotation onto the newest token while its fingerprint is delayed", async () => {
		const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
		const digest = crypto.subtle.digest.bind(crypto.subtle);
		let presentedDigests = 0;
		const secondDigestGate = Promise.withResolvers<void>();
		// Hold the second request's fingerprint of the presented token so the
		// first rotation finishes inside that window.
		vi.spyOn(crypto.subtle, "digest").mockImplementation(
			async (...args: Parameters<SubtleCrypto["digest"]>) => {
				const data = args[1];
				const bytes =
					data instanceof ArrayBuffer
						? new Uint8Array(data)
						: new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
				if (new TextDecoder().decode(bytes) === "refresh-old") {
					presentedDigests += 1;
					if (presentedDigests === 2) await secondDigestGate.promise;
				}
				return digest(...args);
			},
		);
		const firstFetchGate = Promise.withResolvers<void>();
		const fetchMock = stubFetch()
			.mockImplementationOnce(async () => {
				await firstFetchGate.promise;
				return selectedSession("session-one", "refresh-one");
			})
			.mockImplementationOnce(async () =>
				selectedSession("session-two", "refresh-two"),
			);
		const stub = sessionStub("arrival-window");

		const first = stub.rotate(rotationInput("tenant-one"));
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const second = stub.rotate(rotationInput("tenant-two"));
		// The second request has reached the owner while the first is still at
		// Descope. It must count as pending from arrival, before any hashing.
		try {
			await vi.waitFor(async () =>
				expect(await pendingOperations(stub)).toBe(2),
			);
			firstFetchGate.resolve();
			await expect(first).resolves.toMatchObject({ ok: true, generation: 1 });
		} finally {
			firstFetchGate.resolve();
			secondDigestGate.resolve();
			await Promise.allSettled([first, second]);
		}

		await expect(second).resolves.toMatchObject({
			ok: true,
			generation: 2,
			refreshToken: "refresh-two",
		});
		expect(fetchMock.mock.calls.map(cookieHeader)).toEqual([
			"DSR=refresh-old",
			"DSR=refresh-one",
		]);
		expect(
			new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Authorization"),
		).toBe(`Bearer ${env.DESCOPE_PROJECT_ID}`);

		const stored = await storedRows(
			stub,
			"SELECT * FROM refresh_rotation_state",
		);
		const secrets = [
			"refresh-old",
			"refresh-one",
			"refresh-two",
			"session-one",
			"session-two",
		];
		expectNoSecrets(stored, secrets);
		expectNoSecrets(log.mock.calls, secrets);
	});

	it("adopts a Descope-validated refresh successor advanced by consent", async () => {
		const fetchMock = stubFetch()
			.mockImplementationOnce(async () =>
				selectedSession("session-one", "refresh-one"),
			)
			.mockImplementationOnce(async () =>
				selectedSession("session-two", "refresh-two"),
			)
			.mockImplementationOnce(async () => new Response(null, { status: 401 }))
			.mockImplementationOnce(async () =>
				selectedSession("session-three", "refresh-three"),
			);
		const stub = sessionStub("consent-successor");
		const chainInvalid = {
			ok: false,
			clearRefreshCookie: false,
			reason: "refresh_chain_invalid",
		};

		await expect(
			stub.rotate(rotationInput("tenant-one")),
		).resolves.toMatchObject({ generation: 1, refreshToken: "refresh-one" });
		await expect(
			stub.rotate(rotationInput("tenant-one", "refresh-from-consent")),
		).resolves.toMatchObject({ generation: 2, refreshToken: "refresh-two" });
		expect(cookieHeader(fetchMock.mock.calls[1]!)).toBe(
			"DSR=refresh-from-consent",
		);

		// Once the queue has drained, a delayed request must not send a
		// refresh token the broker already consumed back to Descope.
		await expect(stub.rotate(rotationInput("tenant-one"))).resolves.toEqual(
			chainInvalid,
		);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await expect(
			stub.rotate(rotationInput("tenant-one", "stale-refresh")),
		).resolves.toEqual(chainInvalid);
		await expect(
			stub.rotate(rotationInput("tenant-one", "refresh-two")),
		).resolves.toMatchObject({ generation: 3, refreshToken: "refresh-three" });
	});

	it("resumes the current tenant without caller tenant authority, then selects from the rotated successor", async () => {
		const resumeGate = Promise.withResolvers<void>();
		const fetchMock = stubFetch()
			.mockImplementationOnce(async () => {
				await resumeGate.promise;
				return selectedSession("resumed-session", "refresh-resumed");
			})
			.mockImplementationOnce(async () =>
				selectedSession("selected-session", "refresh-selected"),
			);
		const stub = sessionStub("resume-select");

		const resumed = stub.resume({
			refreshToken: "refresh-old",
			traceId: "trace-resume",
		});
		const selected = stub.rotate(rotationInput("tenant-two"));
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		resumeGate.resolve();

		await expect(resumed).resolves.toMatchObject({
			generation: 1,
			refreshToken: "refresh-resumed",
		});
		await expect(selected).resolves.toMatchObject({
			generation: 2,
			refreshToken: "refresh-selected",
		});
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
			"https://auth.tedix.dev/v1/auth/refresh",
		);
		expect(cookieHeader(fetchMock.mock.calls[1]!)).toBe("DSR=refresh-resumed");
	});

	it("logs a content-free validation failure and falls through to Descope refresh", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetchMock = stubFetch(async () =>
			selectedSession("refreshed-session", "refresh-next"),
		);
		const stub = sessionStub("invalid-session-token");

		await expect(
			stub.resume({
				refreshToken: "refresh-old",
				sessionToken: "DS=secret-session-token",
				traceId: "trace-invalid-session",
			}),
		).resolves.toMatchObject({
			ok: true,
			refreshToken: "refresh-next",
			sessionToken: "refreshed-session",
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const records = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
		expect(records).toContainEqual({
			event: "descope.session_token_validation_failed",
			exception: expect.objectContaining({ type: expect.any(String) }),
		});
		expectNoSecrets(records, ["secret-session-token"]);
	});

	it("logs out the newest refresh successor exactly once across retries", async () => {
		const logoutGate = Promise.withResolvers<void>();
		const fetchMock = stubFetch()
			.mockImplementationOnce(async () =>
				selectedSession("resumed-session", "refresh-new"),
			)
			.mockImplementationOnce(async () => {
				await logoutGate.promise;
				return new Response(null, { status: 204 });
			});
		const stub = sessionStub("logout-once");
		await stub.resume({ refreshToken: "refresh-old", traceId: "trace-resume" });

		const logoutInput = {
			refreshToken: "refresh-new",
			traceId: "trace-logout",
		};
		const firstLogout = stub.logout(logoutInput);
		const concurrentLogout = stub.logout(logoutInput);
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
		logoutGate.resolve();
		const revoked = { ok: true, outcome: "revoked" };
		await expect(firstLogout).resolves.toEqual(revoked);
		await expect(concurrentLogout).resolves.toEqual(revoked);
		await expect(stub.logout(logoutInput)).resolves.toEqual({
			ok: true,
			outcome: "already_invalid",
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
			"https://auth.tedix.dev/v1/auth/logout",
		);
		expect(cookieHeader(fetchMock.mock.calls[1]!)).toBe("DSR=refresh-new");
	});

	it("fails closed without persisting or logging credentials, then recovers after Descope validates a new login", async () => {
		const refreshToken = "refresh-must-never-leak";
		const leakedSession = "session-must-never-leak";
		const recoveredSession = sessionJwt("user-after-login", "tenant-one");
		const fetchMock = stubFetch(async (_url, init) =>
			new Headers(init?.headers).get("Cookie") === "DSR=refresh-after-login"
				? selectedSession(recoveredSession, "refresh-after-login-rotated")
				: Response.json({ sessionJwt: leakedSession }, { status: 401 }),
		);
		const log = vi.spyOn(console, "info").mockImplementation(() => undefined);
		const stub = sessionStub("failure");
		const rejected = rotationInput("tenant-one", refreshToken);

		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(stub.rotate(rejected)).resolves.toEqual({
				ok: false,
				clearRefreshCookie: true,
				reason: "descope_rejected",
			});
		}
		expect(fetchMock).toHaveBeenCalledTimes(2);
		const stored = await storedRows(
			stub,
			"SELECT generation, current_fingerprint, status FROM refresh_rotation_state",
		);
		expect(JSON.stringify(stored)).toContain("reauth_required");
		expectNoSecrets(stored, [refreshToken, leakedSession]);
		expect(JSON.stringify(log.mock.calls)).toContain(
			"session_rotation_failure",
		);
		expectNoSecrets(log.mock.calls, [refreshToken, leakedSession]);

		await expect(
			stub.rotate(rotationInput("tenant-one", "refresh-after-login")),
		).resolves.toMatchObject({
			ok: true,
			refreshToken: "refresh-after-login-rotated",
			sessionToken: recoveredSession,
		});
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});
});

describe("public Worker isolation", () => {
	it("does not expose rotation through public fetch", async () => {
		const response = await SELF.fetch("https://auth.tedix.dev/rotate", {
			method: "POST",
			body: JSON.stringify(rotationInput("tenant-one")),
		});

		expect(response.status).toBe(404);
	});

	it("turns an unavailable single-use intent into a no-store recovery page", async () => {
		const intentId = newIntentId();
		const response = await authorizeIntent(intentId);

		expect(response.status).toBe(410);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("Content-Security-Policy")).toContain(
			"default-src 'none'",
		);
		expect(await response.text()).not.toContain(intentId);
	});

	it("trims a long trailing slash run without changing the configured path", async () => {
		const { intent } = await pendingIntent(outboundIntent);
		const fetchMock = stubFetch(async () =>
			Response.json({ url: "https://provider.example/authorize" }),
		);
		const baseUrl = "https://auth.tedix.dev/custom//base";

		const response = await startOutboundConnect(
			authorizeRequest(intent.intentId),
			{
				...env,
				DESCOPE_BASE_URL: `${baseUrl}${"/".repeat(64 * 1024)}`,
			},
			intent,
			"refresh-outbound",
		);

		expect(response.status).toBe(302);
		expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
			`${baseUrl}/v1/outbound/oauth/connect`,
		);
	});

	it("redirects to the outbound provider and consumes its return once", async () => {
		const { intentId } = await pendingIntent(outboundIntent);
		const fetchMock = stubFetch(async () =>
			Response.json({ url: "https://provider.example/authorize" }),
		);

		const started = await authorizeIntent(intentId, {
			Cookie: "TEDIX_DSR=refresh-outbound",
		});
		expect(started.status).toBe(302);
		expect(started.headers.get("Location")).toBe(
			"https://provider.example/authorize",
		);
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(String(url)).toBe(
			`${env.DESCOPE_BASE_URL}/v1/outbound/oauth/connect`,
		);
		expect(new Headers(init?.headers).get("Authorization")).toBe(
			"Bearer test-project:refresh-outbound",
		);
		const body = JSON.parse(String(init?.body));
		expect(body).toEqual({
			appId: "acme-api-staging-oauth",
			options: {
				redirectUrl: `https://auth.tedix.dev/tedix/session/outbound/callback?intent=${intentId}`,
			},
		});

		const callback = () =>
			SELF.fetch(body.options.redirectUrl, { redirect: "manual" });
		const finished = await callback();
		expect(finished.status).toBe(302);
		expect(finished.headers.get("Location")).toBe(
			"https://tedix.os.tedix.dev/oauth/callback",
		);
		expect((await callback()).status).toBe(410);
	});

	it.each([
		["a network failure", () => Promise.reject(new TypeError("network down"))],
		[
			"a provider 503",
			() => Promise.resolve(new Response("unavailable", { status: 503 })),
		],
	])(
		"redirects %s to provider_unavailable without replaying the connect",
		async (_label, outcome) => {
			const { intentId } = await pendingIntent(outboundIntent);
			const fetchMock = stubFetch(outcome);

			const response = await authorizeIntent(intentId, {
				Cookie: "TEDIX_DSR=refresh-outbound",
			});
			expect(response.status).toBe(302);
			expect(response.headers.get("Location")).toBe(
				"https://tedix.os.tedix.dev/oauth/callback?connectError=provider_unavailable",
			);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		},
	);

	const namedAccount = {
		...outboundIntent,
		outboundAppId: "microsoft",
		outboundUserId: "alice",
		outboundExternalIdentifier: "tedix_11111111-1111-4111-8111-111111111111",
	};

	it("rejects another central user's cookie before initiating a named account grant", async () => {
		const { intentId } = await pendingIntent(namedAccount);
		const fetchMock = stubFetch();
		const response = await authorizeIntent(intentId, {
			Cookie: `TEDIX_DSR=${jwt({ sub: "bob" })}`,
		});
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toContain("account_mismatch");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("forwards the persisted named selector, tenant and exact scopes", async () => {
		const outboundScopes = [
			"openid",
			"email",
			"profile",
			"https://www.googleapis.com/auth/gmail.readonly",
		];
		const { intentId } = await pendingIntent({
			...namedAccount,
			outboundAppId: "google-gmail",
			tenantId: "org_tedix",
			outboundScopes,
		});
		const fetchMock = stubFetch(async () =>
			Response.json({ url: "https://provider.example/authorize" }),
		);
		await authorizeIntent(intentId, {
			Cookie: `TEDIX_DSR=${jwt({ sub: "alice" })}`,
		});
		expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
			appId: "google-gmail",
			tenantId: "org_tedix",
			tenantLevel: true,
			options: {
				redirectUrl: `https://auth.tedix.dev/tedix/session/outbound/callback?intent=${intentId}`,
				externalIdentifier: namedAccount.outboundExternalIdentifier,
				scopes: outboundScopes,
			},
		});
	});

	it("sends a refresh-less outbound intent to the login page without workspace preparation", async () => {
		const { intentId, intent } = await pendingIntent(outboundIntent);
		const response = await authorizeIntent(intentId);
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe(
			`https://os.tedix.dev/login?intent=${intentId}&outbound=1&expires=${intent.expiresAt}`,
		);
	});

	it("redirects the authorized intent, writes the rotated cookie, and consumes the code once", async () => {
		const { intentId, intent, owner } = await pendingIntent();
		const { sessionToken } = stubSession(
			"user-one",
			"refresh-rotated",
			intent.tenantId,
		);

		const response = await authorizeIntent(intentId, {
			Cookie: "TEDIX_DSR=refresh-first",
		});

		expect(response.status).toBe(302);
		const location = new URL(response.headers.get("Location")!);
		expect(location.origin).toBe(intent.targetOrigin);
		expect(location.pathname).toBe(intent.callbackPath);
		expect(location.searchParams.get("intent")).toBe(intentId);
		const code = location.searchParams.get("code")!;
		expect(response.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^TEDIX_DSR=refresh-rotated;(?!.*Domain=)/),
		);

		await expect(exchangeCode(owner, intent, code)).resolves.toMatchObject({
			kind: "session",
			sessionJwt: sessionToken,
			subject: "user-one",
			tenantId: intent.tenantId,
		});
		await expect(exchangeCode(owner, intent, code)).resolves.toBeNull();

		const stored = await storedRows(owner, "SELECT * FROM session_intent");
		expectNoSecrets(stored, [sessionToken, code]);
	});

	it("coalesces concurrent first-login rotations of one DSR into a single Descope rotation", async () => {
		const sessionToken = sessionJwt("user-concurrent");
		const fetchGate = Promise.withResolvers<void>();
		const fetchMock = stubFetch(async () => {
			await fetchGate.promise;
			return selectedSession(sessionToken, "refresh-rotated");
		});
		const ownerId = await sha256("refresh-coalesce");
		const secondRotationArrives = await waitForSecondRotation(
			env.SESSION_ROTATION.getByName(ownerId),
		);
		const intents = await Promise.all([pendingIntent(), pendingIntent()]);
		const pending = intents.map(({ intentId }) =>
			authorizeIntent(intentId, { Cookie: "TEDIX_DSR=refresh-coalesce" }),
		);

		try {
			await secondRotationArrives();
		} finally {
			fetchGate.resolve();
			await Promise.allSettled(pending);
		}

		const responses = await Promise.all(pending);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		for (const [index, { owner, intent }] of intents.entries()) {
			const response = responses[index]!;
			expect(response.headers.getSetCookie()).toContainEqual(
				expect.stringContaining(`TEDIX_AUTH_SESSION_ID=${ownerId};`),
			);
			await expect(
				exchangeCode(owner, intent, callbackCode(response)),
			).resolves.toMatchObject({ kind: "session", sessionJwt: sessionToken });
		}
	});

	it.each([
		["org_from_descope", "the Descope-selected tenant"],
		[null, "no tenant so OS can show the organization picker"],
	])(
		"resumes with tenant %s (%s) without accepting tenant authority from the caller",
		async (descopeTenant) => {
			const { intentId, intent, owner } = await pendingIntent({
				operation: "resume_session",
				redirectPath: "/",
				tenantId: null,
			});
			const { sessionToken } = stubSession(
				"user-resumed",
				"refresh-resumed",
				descopeTenant,
			);

			const response = await authorizeIntent(intentId, {
				Cookie: `TEDIX_DSR=refresh-resume-${descopeTenant}`,
			});
			await expect(
				exchangeCode(owner, intent, callbackCode(response)),
			).resolves.toMatchObject({
				kind: "session",
				sessionJwt: sessionToken,
				subject: "user-resumed",
				tenantId: descopeTenant,
			});
		},
	);

	it("ends verified custom-host sessions after reauthorization and launcher sign-out without a refresh cookie", async () => {
		const targetOrigin = "https://share.example.com";
		const customHost = { organizationId: "org-acme", tenantId: "T-acme" };
		const brokerEnv = {
			...env,
			API_SERVICE: {
				fetch: async () =>
					Response.json({
						json: {
							provisioned: true,
							organizationId: customHost.organizationId,
							descopeTenantId: customHost.tenantId,
						},
					}),
			},
		} as BrokerEnv;
		const broker = new OsSessionBroker(createExecutionContext(), brokerEnv);
		const signIn = async (signInId: string, previousFamily?: string) => {
			const { intentId } = await pendingIntent({
				customHost,
				targetOrigin,
				tenantId: customHost.tenantId,
				redirectPath: "/",
			});
			const sessionToken = jwt({
				sub: "user-custom",
				dct: customHost.tenantId,
				exp: now() + 300,
				jti: signInId,
			});
			stubFetch(async () =>
				selectedSession(sessionToken, "rotated-" + signInId),
			);
			const refreshCookie = `TEDIX_DSR=custom-${signInId}`;
			const issued = await authorize(
				previousFamily
					? authorizeRequest(
							intentId,
							{
								Cookie: `${refreshCookie}; ${previousFamily}; ${await sendToForm(intentId, brokerEnv)}`,
								Origin: "https://os.tedix.dev",
							},
							{
								body: new URLSearchParams({ session_token: sessionToken }),
								method: "POST",
							},
						)
					: authorizeRequest(intentId, { Cookie: refreshCookie }),
				brokerEnv,
			);
			expect(issued.status).toBe(302);
			const family = issued.headers
				.getSetCookie()
				.find((c) => c.startsWith("TEDIX_AUTH_SESSION_ID="))!
				.split(";")[0]!;
			return { family, sessionToken };
		};
		const { family, sessionToken } = await signIn("first");
		const other = await signIn("second");
		expect(await broker.customSessionActive(targetOrigin, sessionToken)).toBe(
			true,
		);
		expect(
			await broker.customSessionActive(
				"https://other.example.com",
				sessionToken,
			),
		).toBe(false);
		const replacement = await signIn("reauthorized", family);
		expect(replacement.family).not.toBe(family);
		expect(
			await broker.customSessionActive(targetOrigin, replacement.sessionToken),
		).toBe(true);
		const logout = await pendingIntent({
			operation: "logout",
			targetOrigin: "https://os.tedix.dev",
			tenantId: null,
		});
		const result = await authorizeIntent(logout.intentId, {
			Cookie: replacement.family,
		});
		expect(result.status).toBe(302);
		expect(await broker.customSessionActive(targetOrigin, sessionToken)).toBe(
			false,
		);
		expect(
			await broker.customSessionActive(targetOrigin, replacement.sessionToken),
		).toBe(false);
		expect(
			await broker.customSessionActive(targetOrigin, other.sessionToken),
		).toBe(true);
	});

	it("revokes logout once, expires browser credentials, and grants retries", async () => {
		const fetchMock = stubFetch(
			async () => new Response(null, { status: 204 }),
		);
		const logoutIntent = {
			operation: "logout",
			redirectPath: "/signed-out",
			tenantId: null,
		} as const;

		const authenticated = {
			Cookie:
				"DSR=logout-refresh; TEDIX_AUTH_SESSION_ID=browser_session_1234567890",
		};
		for (const headers of [authenticated, authenticated, undefined]) {
			const { intentId, intent, owner } = await pendingIntent(logoutIntent);
			const response = await authorizeIntent(intentId, headers);
			expect(response.headers.getSetCookie()).toEqual(
				expect.arrayContaining([
					expect.stringMatching(/^DSR=;.*Max-Age=0/),
					expect.stringMatching(/^TEDIX_AUTH_SESSION_ID=;.*Max-Age=0/),
				]),
			);
			await expect(
				exchangeCode(owner, intent, callbackCode(response)),
			).resolves.toEqual({ kind: "logout" });
		}
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it.each([
		["an organization", "https://meadow.os.tedix.dev", true],
		["the chooser", "https://os.tedix.dev", true],
		["the CLI sign-in page", "https://os.tedix.dev", false],
	])("marks a sign-out from %s for every OS host", async (_, origin, marks) => {
		const { intentId } = await pendingIntent({
			operation: "logout",
			targetOrigin: origin,
			tenantId: null,
			...(!marks && {
				surface: "cli",
				callbackPath: SESSION_BROKER_CALLBACK_PATHS.cli,
			}),
		});
		const response = await authorizeIntent(intentId);
		expect(response.status).toBe(302);
		const marker = response.headers
			.getSetCookie()
			.find((cookie) => cookie.startsWith("__Secure-tedix-signed-out="));
		if (!marks) return expect(marker).toBeUndefined();
		expect(marker).toMatch(
			/=\d+; Max-Age=2419200; Domain=tedix\.dev; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
		);
	});

	it("refuses to grant logout when API cache invalidation fails", async () => {
		// The success path runs through the fixture API in the logout test above.
		const { intentId } = await pendingIntent({
			operation: "logout",
			tenantId: null,
		});
		await expect(
			brokerWorker.fetch(authorizeRequest(intentId), {
				...env,
				API_SERVICE: { fetch: async () => new Response(null, { status: 503 }) },
			} as unknown as BrokerEnv),
		).rejects.toThrow("Identity cache invalidation failed");
	});

	it.each([true, false])(
		"finishes OS frame renewal in the product callback (refresh cookie present: %s)",
		async (hasRefresh) => {
			const user = "user-renewal";
			const { intentId, intent } = await pendingIntent({
				renewalSubject: user,
			});
			const refresh = jwt({ exp: now() + 2400, iat: now(), sub: user });
			stubSession(user, "refresh-renewed", intent.tenantId);
			const response = await authorizeIntent(intentId, {
				...(hasRefresh && { Cookie: `TEDIX_DSR=${refresh}` }),
				"Sec-Fetch-Dest": "iframe",
				"Sec-Fetch-Site": "same-site",
			});
			expect(response.status).toBe(302);
			const location = new URL(response.headers.get("Location")!);
			expect(location.origin).toBe(intent.targetOrigin);
			expect(location.pathname).toBe(intent.callbackPath);
			expect(location.searchParams.has("code")).toBe(hasRefresh);
			expect(location.searchParams.get("error")).toBe(
				hasRefresh ? null : "reauth_required",
			);
		},
	);

	it("shows the organization sign-in hint only when clearing the rejected session", async () => {
		const fetchMock = stubFetch(
			async () => new Response(null, { status: 403 }),
		);
		const denied = await pendingIntent({ tenantId: "former" });
		const response = await authorizeIntent(denied.intentId, {
			Cookie: "TEDIX_DSR=previous-refresh",
		});
		expect(fetchMock).toHaveBeenCalledOnce();
		const recovery = new URL(response.headers.get("Location")!);
		expect(recovery.pathname).toBe("/login");
		expect(recovery.searchParams.get("intent")).toBe(denied.intentId);
		expect(recovery.searchParams.get("organization")).toBe("1");
		expect(response.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^TEDIX_DSR=;.*Max-Age=0/),
		);

		const next = await pendingIntent({ redirectPath: "/usage" });
		const login = new URL(
			(await authorizeIntent(next.intentId)).headers.get("Location")!,
		);
		expect(login.pathname).toBe("/login");
		expect(login.searchParams.has("organization")).toBe(false);
		expect(login.searchParams.get("intent")).toBe(next.intentId);
		await expect(next.owner.readPending()).resolves.toMatchObject({
			redirectPath: "/usage",
			tenantId: next.intent.tenantId,
		});
	});

	it("sends one refresh recovery to central login, expires ambiguous cookies, and then fails closed", async () => {
		const { intentId, intent } = await pendingIntent();

		const response = await authorizeIntent(intentId, {
			Cookie: "TEDIX_DSR=host; TEDIX_DSR=parent",
		});

		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe(
			`https://os.tedix.dev/login?intent=${intentId}&expires=${intent.expiresAt}&organization=1`,
		);
		expect(response.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^DSR=;.*Max-Age=0/),
		);

		const repeated = await authorizeIntent(intentId);
		const repeatedLocation = new URL(repeated.headers.get("Location")!);
		expect(repeatedLocation.origin).toBe(intent.targetOrigin);
		expect(repeatedLocation.searchParams.get("error")).toBe("reauth_required");
	});

	it("returns a silent request to the product instead of central login", async () => {
		const { intentId, intent } = await pendingIntent({ silent: true });
		const response = await authorizeIntent(intentId);
		const location = new URL(response.headers.get("Location")!);
		expect(location.origin).toBe(intent.targetOrigin);
		expect(location.pathname).toBe(intent.callbackPath);
		expect(location.searchParams.get("error")).toBe("reauth_required");
	});

	it("uses the broker-owned refresh cookie when Descope DSR scopes are ambiguous", async () => {
		const log = vi.spyOn(console, "info");
		const { intentId, intent } = await pendingIntent();
		const { fetchMock } = stubSession(
			"user-canonical-refresh",
			"refresh-canonical-next",
			intent.tenantId,
		);

		const response = await authorizeIntent(intentId, {
			Cookie:
				"TEDIX_DSR=refresh-canonical; DSR=refresh-host; DSR=refresh-domain; DSR=refresh-domain",
		});

		expect(log).toHaveBeenCalledWith(
			JSON.stringify({
				eventCode: "session_duplicate_refresh_cookies",
				brokerRefreshCookieCount: 1,
				descopeRefreshCookieCount: 3,
			}),
		);
		expect(response.status).toBe(302);
		expect(cookieHeader(fetchMock.mock.calls[0]!)).toBe(
			"DSR=refresh-canonical",
		);
	});

	it("adopts a consent-advanced successor over the stale broker cookie", async () => {
		const { intentId, intent } = await pendingIntent();
		// The broker's own TEDIX_DSR twin was consumed by the inbound-app
		// consent flow's refresh; Descope set the newer successor under DSR.
		const staleBroker = jwt({ iat: now() - 600, sub: "user-advance" });
		const consentSuccessor = jwt({ iat: now() - 30, sub: "user-advance" });
		const { fetchMock } = stubSession(
			"user-advance",
			"refresh-advanced-next",
			intent.tenantId,
		);

		const response = await authorizeIntent(intentId, {
			Cookie: `TEDIX_DSR=${staleBroker}; DSR=${consentSuccessor}`,
		});

		expect(response.status).toBe(302);
		// The newest same-subject issuance is presented — never the stale value
		// whose replay would trip Descope reuse detection.
		expect(cookieHeader(fetchMock.mock.calls[0]!)).toBe(
			`DSR=${consentSuccessor}`,
		);
	});

	it("adopts the newest same-subject DSR after a fresh authenticated handoff", async () => {
		const { intentId, intent } = await pendingIntent();
		const user = "user-fresh-handoff";
		const sessionToken = jwt({
			dct: intent.tenantId,
			exp: now() + 300,
			iat: now(),
			sub: user,
		});
		const oldRefresh = jwt({ exp: now() + 2_400, iat: now() - 10, sub: user });
		const currentRefresh = jwt({ exp: now() + 2_400, iat: now(), sub: user });
		const { fetchMock } = stubSession(
			user,
			"refresh-adopted-next",
			intent.tenantId,
		);

		const response = await authorizeIntent(
			intentId,
			{
				Cookie: `${await sendToForm(intentId)}; DSR=${oldRefresh}; DSR=${currentRefresh}; DS=session-old; DS=session-current; TEDIX_AUTH_SESSION_ID=browser_session_old_123; TEDIX_AUTH_SESSION_ID=browser_session_other_456`,
				Origin: "https://os.tedix.dev",
			},
			{
				body: new URLSearchParams({ session_token: sessionToken }),
				method: "POST",
			},
		);

		expect(response.status).toBe(302);
		expect(cookieHeader(fetchMock.mock.calls[0]!)).toBe(
			`DSR=${currentRefresh}`,
		);
	});

	it("takes a sign-in form's result only from the browser it sent to the form", async () => {
		const post = (intentId: string, cookie: string, sessionToken: string) =>
			authorizeIntent(
				intentId,
				{ Cookie: cookie, Origin: "https://os.tedix.dev" },
				{
					body: new URLSearchParams({ session_token: sessionToken }),
					method: "POST",
				},
			);
		const user = "user-form-browser";
		const refresh = jwt({ exp: now() + 2_400, iat: now(), sub: user });
		const { fetchMock, sessionToken } = stubSession(
			user,
			"refresh-form-next",
			"org_tedix",
		);

		const { intentId, owner } = await pendingIntent();
		const browser = await sendToForm(intentId);
		const refused = await post(
			intentId,
			`TEDIX_DSR=own-session; DSR=${refresh}`,
			sessionToken,
		);
		expect(
			new URL(refused.headers.get("Location")!).searchParams.get("error"),
		).toBe("invalid_request");
		const cleared = refused.headers.getSetCookie();
		expect(cleared).toContainEqual(expect.stringMatching(/^DSR=;/));
		expect(cleared.join("\n")).not.toContain("TEDIX_DSR=");
		await expect(owner.readPending()).resolves.not.toBeNull();

		// A request without a form gets one.
		const unasked = await pendingIntent();
		const formOpened = await post(
			unasked.intentId,
			`DSR=${refresh}`,
			sessionToken,
		);
		expect(formOpened.headers.get("Location")).toContain("/login?intent=");
		expect(formOpened.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^DSR=;/),
		);

		// Descope's cookie counts beside the broker's own.
		const later = await pendingIntent();
		const laterPage = await authorizeIntent(later.intentId, {
			Cookie: `DSR=${refresh}`,
		});
		expect(laterPage.headers.get("Location")).toContain("/login?intent=");
		expect(fetchMock).not.toHaveBeenCalled();

		const accepted = await post(
			intentId,
			`DSR=${refresh}; ${browser}`,
			sessionToken,
		);
		expect(callbackCode(accepted)).toBeTruthy();
	});

	it("opens a new form beside an existing session and signs in the form's user", async () => {
		const { intentId } = await pendingIntent({ newForm: true });
		const own = `TEDIX_DSR=${jwt({ exp: now() + 2_400, iat: now(), sub: "user-earlier" })}`;
		const opened = await authorizeIntent(intentId, { Cookie: own });
		expect(opened.headers.get("Location")).toContain("/login?intent=");
		const set = opened.headers.getSetCookie();
		expect(set.join("\n")).not.toContain("TEDIX_DSR=");
		const browser = set
			.find((cookie) => cookie.startsWith("TEDIX_SIGN_IN_BROWSER="))!
			.split(";")[0]!;
		const chosen = jwt({ exp: now() + 2_400, iat: now(), sub: "user-chosen" });
		const { fetchMock, sessionToken } = stubSession(
			"user-chosen",
			"refresh-chosen-next",
			"org_tedix",
		);
		const accepted = await authorizeIntent(
			intentId,
			{
				Cookie: `${own}; DSR=${chosen}; ${browser}`,
				Origin: "https://os.tedix.dev",
			},
			{
				body: new URLSearchParams({ session_token: sessionToken }),
				method: "POST",
			},
		);
		expect(callbackCode(accepted)).toBeTruthy();
		expect(cookieHeader(fetchMock.mock.calls[0]!)).toBe(`DSR=${chosen}`);
	});

	it.each(["session", "logout"] as const)(
		"physically clears an unexchanged %s grant when its alarm fires",
		async (kind) => {
			const { owner } = await pendingIntent(
				kind === "logout" ? { operation: "logout", tenantId: null } : {},
			);
			const codeHash = `sha256-${"d".repeat(43)}`;
			const sessionToken = sessionJwt("user-alarm");
			const grant = { codeExpiresAt: now() + 30, codeHash };
			if (kind === "logout") await owner.storeLogoutGrant(grant);
			else
				await owner.storeSessionGrant({
					...grant,
					sessionExpiresAt: now() + 300,
					sessionJwt: sessionToken,
					subject: "user-alarm",
					tenantId: "org_tedix",
				});

			await runInDurableObject(owner, (instance: SessionIntentOwner) =>
				instance.alarm(),
			);
			const stored = await storedRows(owner, "SELECT * FROM session_intent");
			expectNoSecrets(stored, [sessionToken, codeHash]);
			expect(JSON.stringify(stored)).toContain('"status":"failed"');
		},
	);
});

describe("explicit persisted session grant fields", () => {
	it.each(["grant_kind", "granted_tenant_id"] as const)(
		"rejects missing %s without consuming the grant",
		async (missingField) => {
			const { intent, owner } = await pendingIntent();
			const code = "g".repeat(43);
			expect(
				await owner.storeSessionGrant({
					codeHash: await sha256(code),
					codeExpiresAt: now() + 30,
					sessionExpiresAt: now() + 300,
					sessionJwt: "synthetic-session",
					subject: "user-one",
					tenantId: intent.tenantId,
				}),
			).toBe(true);
			await runInDurableObject(owner, (_instance, state) => {
				state.storage.sql.exec(
					`UPDATE session_intent SET ${missingField} = NULL`,
				);
			});
			await expect(exchangeCode(owner, intent, code)).resolves.toBeNull();
			const [row] = await storedRows(
				owner,
				"SELECT status FROM session_intent",
			);
			expect(row?.status).toBe("granted");
		},
	);
});

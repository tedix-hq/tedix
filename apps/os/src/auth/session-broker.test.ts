// @vitest-environment node
import { validateToken } from "@tedix/auth/jwt";
import type { SessionBrokerRpc } from "@tedix/auth/session-broker";
import { resolveOsTenant } from "@/shared/os-tenant";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	CLI_BROKER_CORRELATION_COOKIE,
	CLI_BROKER_SESSION_COOKIE,
	handleOsSessionBroker,
	OS_BROKER_SESSION_COOKIE,
} from "./session-broker";

vi.mock("@tedix/auth/jwt", async (original) => ({
	...(await original<typeof import("@tedix/auth/jwt")>()),
	validateToken: vi.fn(),
}));

const validate = vi.mocked(validateToken);
const host = resolveOsTenant("acme.os.tedix.dev");
const env = {
	DESCOPE_PROJECT_ID: "project",
};

describe("OS broker status", () => {
	beforeEach(() => {
		validate.mockReset();
	});

	function tenantStatus(dct: string | undefined, expiresAt: number) {
		validate.mockResolvedValue({
			aud: ["project"],
			dct,
			email: "member@example.com",
			exp: expiresAt,
			iat: Math.floor(Date.now() / 1000) - 1,
			iss: "project",
			name: "Member",
			sub: "user-1",
		});
		return handleOsSessionBroker(
			new Request("https://acme.os.tedix.dev/auth/session-broker/status", {
				headers: { Cookie: `${OS_BROKER_SESSION_COOKIE}=session-jwt` },
			}),
			env,
			host,
			"T-acme",
		);
	}

	it("returns only identity metadata and expiry for a fresh session", async () => {
		const expiresAt = Math.floor(Date.now() / 1000) + 120;
		const response = await tenantStatus("T-acme", expiresAt);

		expect(response?.status).toBe(200);
		expect(await response?.json()).toEqual({
			authenticated: true,
			expiresAt,
			tenantId: "T-acme",
			subject: "user-1",
			user: { email: "member@example.com", name: "Member" },
		});
	});

	it.each([
		["a tenantless session", undefined],
		["a session selected for another tenant", "T-other"],
	])("reissues %s before mounting a tenant OS", async (_label, dct) => {
		const response = await tenantStatus(
			dct,
			Math.floor(Date.now() / 1000) + 120,
		);

		expect(response?.status).toBe(401);
		expect(await response?.json()).toEqual({
			authenticated: false,
			renewalRequired: true,
		});
	});

	it.each(["matching user", "different user", "broker error"] as const)(
		"completes frame renewal without navigation for %s",
		async (outcome) => {
			const now = Math.floor(Date.now() / 1000);
			validate.mockResolvedValue({
				aud: ["project"],
				dct: "T-acme",
				exp: now + 30,
				iat: now - 1,
				iss: "project",
				sub: "user-1",
			});
			const createIntent = vi.fn(async () => ({
				authorizeUrl: "https://auth.tedix.dev/tedix/session/authorize",
				intentId: "a".repeat(43),
				expiresAt: Math.floor(Date.now() / 1000) + 60,
			}));
			const brokerEnv = {
				...env,
				OS_SESSION_BROKER: {
					createIntent,
					exchangeCode: vi.fn(async () => ({
						kind: "session" as const,
						sessionJwt: "renewed-jwt",
						expiresAt: now + 300,
						subject: outcome === "different user" ? "user-2" : "user-1",
						tenantId: "T-acme",
					})),
				},
			};
			const start = await handleOsSessionBroker(
				new Request("https://acme.os.tedix.dev/auth/session-broker/renew", {
					headers: {
						Cookie: `${OS_BROKER_SESSION_COOKIE}=session-jwt`,
						"Sec-Fetch-Dest": "iframe",
						"Sec-Fetch-Site": "same-origin",
					},
				}),
				brokerEnv,
				host,
				"T-acme",
			);
			expect(start?.status).toBe(302);
			expect(createIntent).toHaveBeenCalledWith(
				expect.objectContaining({
					renewalSubject: "user-1",
					tenantId: "T-acme",
				}),
			);
			const correlation = start!.headers.getSetCookie()[0]!.split(";")[0]!;
			const callbackQuery =
				outcome === "broker error"
					? "error=reauth_required"
					: `intent=${"a".repeat(43)}&code=code`;
			const callback = await handleOsSessionBroker(
				new Request(
					`https://acme.os.tedix.dev/auth/session-broker/callback?${callbackQuery}`,
					{
						headers: {
							Cookie: `${correlation}; ${OS_BROKER_SESSION_COOKIE}=session-jwt`,
							"Sec-Fetch-Dest": "iframe",
						},
					},
				),
				brokerEnv,
				host,
				"T-acme",
			);
			expect(callback?.status).toBe(200);
			expect(callback?.headers.get("Location")).toBeNull();
			const cookies = callback!.headers.getSetCookie();
			expect(cookies).toContainEqual(
				expect.stringMatching(/^__Host-tedix-os-renewal=;/),
			);
			if (outcome === "matching user") {
				expect(cookies).toContainEqual(
					expect.stringMatching(/^__Host-tedix-os-session=renewed-jwt;/),
				);
			} else {
				expect(cookies).toHaveLength(1);
			}
		},
	);

	it("normalises the bounce redirect before it reaches start", async () => {
		const response = await handleOsSessionBroker(
			new Request(
				"https://acme.os.tedix.dev/auth/session-broker/continue?redirect_to=https%3A%2F%2Fattacker.example%2F",
				{ headers: { "Sec-Fetch-Site": "cross-site" } },
			),
			{
				...env,
				OS_SESSION_BROKER: { createIntent: vi.fn(), exchangeCode: vi.fn() },
			},
			host,
			"T-acme",
		);
		expect(response?.status).toBe(200);
		expect(await response?.text()).toContain(
			'url=/auth/session-broker/start?redirect_to=%2F"',
		);
	});

	it("rejects a malformed CLI-selected tenant before creating an intent", async () => {
		const createIntent = vi.fn();
		const response = await handleOsSessionBroker(
			new Request(
				"https://os.tedix.dev/cli/session-broker/start?tenant_id=https%3A%2F%2Fevil.example&redirect_to=%2Fcli%2Flogin",
				{ headers: { "Sec-Fetch-Site": "same-origin" } },
			),
			{ ...env, CLI_SESSION_BROKER: { createIntent, exchangeCode: vi.fn() } },
			resolveOsTenant("os.tedix.dev"),
			null,
		);

		expect(response?.status).toBe(400);
		expect(createIntent).not.toHaveBeenCalled();
	});

	it("clears the CLI session when OS logout begins", async () => {
		const response = await handleOsSessionBroker(
			new Request(
				"https://os.tedix.dev/auth/session-broker/start?operation=logout",
				{
					headers: { "Sec-Fetch-Site": "same-origin" },
				},
			),
			{
				...env,
				OS_SESSION_BROKER: {
					createIntent: vi.fn().mockResolvedValue({
						authorizeUrl: "https://auth.tedix.dev/login",
						expiresAt: Math.floor(Date.now() / 1000) + 600,
						intentId: "intent-1",
					}),
					exchangeCode: vi.fn(),
				},
			},
			resolveOsTenant("os.tedix.dev"),
			null,
		);

		const cookies = response?.headers.getSetCookie().join("\n") ?? "";
		expect(cookies).toContain(`${CLI_BROKER_SESSION_COOKIE}=;`);
		expect(cookies).toContain(`${CLI_BROKER_CORRELATION_COOKIE}=;`);
	});
});

describe("sign-in after OS logout", () => {
	const previousOrigin = "https://acme.os.tedix.dev";
	const launcherOrigin = "https://os.tedix.dev";
	const nextOrigin = "https://other.os.tedix.dev";
	const intentId = "a".repeat(43);

	async function journey(
		origin: string,
		tenantId: string | null,
		query: string,
		result: Awaited<ReturnType<SessionBrokerRpc["exchangeCode"]>>,
	) {
		const createIntent = vi.fn<SessionBrokerRpc["createIntent"]>(async () => ({
			authorizeUrl: `https://auth.tedix.dev/tedix/session/authorize?intent=${intentId}`,
			intentId,
			expiresAt: Math.floor(Date.now() / 1000) + 60,
		}));
		const brokerEnv = {
			OS_SESSION_BROKER: { createIntent, exchangeCode: async () => result },
		};
		const handle = (path: string, headers: HeadersInit) =>
			handleOsSessionBroker(
				new Request(`${origin}/auth/session-broker/${path}`, { headers }),
				brokerEnv,
				resolveOsTenant(new URL(origin).hostname),
				tenantId,
			);
		const start = await handle(`start?${query}`, {
			"Sec-Fetch-Site": "same-origin",
		});
		expect(start?.status).toBe(302);
		const correlation = start!.headers.getSetCookie()[0]!.split(";")[0]!;
		const callback = await handle(`callback?intent=${intentId}&code=code`, {
			Cookie: correlation,
		});
		return { intent: createIntent.mock.calls[0]![0], callback: callback! };
	}

	it("verifies a second account without selecting the previous account's organization", async () => {
		const logout = await journey(previousOrigin, "T-acme", "operation=logout", {
			kind: "logout",
		});
		expect(logout.callback.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^__Host-tedix-os-session=;/),
		);
		const landing = new URL(
			logout.callback.headers.get("Location")!,
			previousOrigin,
		);
		expect(landing.href).toBe(`${launcherOrigin}/`);

		// This person's only tenant is T-other. Their first verified session must
		// work on the chooser without first requesting a session for T-acme.
		const nextSession = {
			kind: "session" as const,
			sessionJwt: "other-user-jwt",
			expiresAt: Math.floor(Date.now() / 1000) + 600,
			subject: "other-user",
			tenantId: "T-other",
		};
		const signIn = await journey(
			landing.origin,
			null,
			"redirect_to=%2F",
			nextSession,
		);
		expect(signIn.intent).toMatchObject({
			operation: "resume_session",
			tenantId: null,
			targetOrigin: launcherOrigin,
		});
		expect(signIn.callback.headers.get("Location")).toBe("/");
		expect(signIn.callback.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^__Host-tedix-os-session=other-user-jwt;/),
		);

		const deepLink = "/workspace/123?panel=files";
		const query = new URLSearchParams({ redirect_to: deepLink }).toString();
		const allowed = await journey(nextOrigin, "T-other", query, nextSession);
		expect(allowed.intent).toMatchObject({
			operation: "issue_session",
			tenantId: "T-other",
		});
		expect(allowed.callback.headers.get("Location")).toBe(deepLink);
		const denied = await journey(previousOrigin, "T-acme", query, nextSession);
		expect(denied.callback.headers.get("Location")).toBe(
			"/?error=session_unavailable",
		);
		expect(denied.callback.headers.getSetCookie()).toContainEqual(
			expect.stringMatching(/^__Host-tedix-os-session=;/),
		);
	});

	it("keeps the explicit desktop account-switch destination", async () => {
		const destination = "/auth/desktop/sign-in?state=desktop-key";
		const query = new URLSearchParams({
			operation: "logout",
			redirect_to: destination,
		}).toString();
		const { callback } = await journey(previousOrigin, "T-acme", query, {
			kind: "logout",
		});
		expect(callback.headers.get("Location")).toBe(destination);
	});
});

describe("custom hostname sign-in", () => {
	it("ignores a conflicting tenant selection on a custom host", async () => {
		const createIntent = vi.fn(async () => ({
			authorizeUrl:
				"https://auth.tedix.dev/tedix/session/authorize?intent=custom",
			intentId: "i".repeat(43),
			expiresAt: Math.floor(Date.now() / 1000) + 600,
		}));
		await handleOsSessionBroker(
			new Request(
				"https://share.example.com/auth/session-broker/start?tenant_id=T-other",
				{
					headers: { "Sec-Fetch-Site": "same-origin" },
				},
			),
			{ OS_SESSION_BROKER: { createIntent, exchangeCode: vi.fn() } },
			{ kind: "tenant", slug: "acme" },
			"T-acme",
			{ organizationId: "org-acme", tenantId: "T-acme" },
		);
		expect(createIntent).toHaveBeenCalledWith(
			expect.objectContaining({
				targetOrigin: "https://share.example.com",
				tenantId: "T-acme",
				operation: "issue_session",
			}),
		);
	});

	it("keeps the same-origin start guard on custom hosts", async () => {
		const createIntent = vi.fn();
		const response = await handleOsSessionBroker(
			new Request(
				"https://share.example.com/auth/session-broker/start?redirect_to=%2Fs%2Fpermanent-link",
				{
					headers: {
						"Sec-Fetch-Site": "cross-site",
						Referer: "https://attacker.example/",
					},
				},
			),
			{ OS_SESSION_BROKER: { createIntent, exchangeCode: vi.fn() } },
			{ kind: "tenant", slug: "acme" },
			"T-acme",
			{ organizationId: "org-acme", tenantId: "T-acme" },
		);
		expect(response?.status).toBe(403);
		expect(createIntent).not.toHaveBeenCalled();
	});
});

import { describe, expect, it } from "vite-plus/test";
import type {
	CreateSessionBrokerIntentInput,
	ExchangeSessionBrokerCodeInput,
	SessionBrokerRpc,
} from "./session-broker";
import {
	continueProductSessionBroker,
	finishProductSessionBroker,
	startProductSessionBroker,
} from "./product-session-broker";

const PRODUCT_COOKIE = "__Host-tedix-os-session" as const;
const CORRELATION_COOKIE = "__Host-tedix-os-broker" as const;
const INTENT = "intent_123456789012345678901234";
const CODE = "code_12345678901234567890123456";

function broker(overrides: Partial<SessionBrokerRpc> = {}): SessionBrokerRpc {
	return {
		async createIntent(_input: CreateSessionBrokerIntentInput) {
			return {
				authorizeUrl: `https://auth.tedix.dev/tedix/session/authorize?intent=${INTENT}`,
				expiresAt: Math.floor(Date.now() / 1000) + 60,
				intentId: INTENT,
			};
		},
		async exchangeCode(_input: ExchangeSessionBrokerCodeInput) {
			return {
				expiresAt: Math.floor(Date.now() / 1000) + 600,
				kind: "session" as const,
				sessionJwt: "broker-session-jwt",
				subject: "user-1",
				tenantId: "tenant-1",
			};
		},
		...overrides,
	};
}

async function start(operation: "issue_session" | "resume_session" | "logout") {
	return startProductSessionBroker({
		broker: broker(),
		correlationCookie: CORRELATION_COOKIE,
		operation,
		productCookie: PRODUCT_COOKIE,
		requireSameOriginStart: true,
		redirectPath: "/organizations",
		request: new Request(
			"https://tedix.os.tedix.dev/auth/session-broker/start",
			{
				headers: { "Sec-Fetch-Site": "same-origin" },
			},
		),
		surface: "os",
		tenantId: operation === "issue_session" ? "tenant-1" : null,
	});
}

describe("product session broker handoff", () => {
	it("rejects a cross-site start before creating an intent", async () => {
		let created = false;
		const response = await startProductSessionBroker({
			broker: broker({
				async createIntent() {
					created = true;
					throw new Error("must not run");
				},
			}),
			correlationCookie: CORRELATION_COOKIE,
			operation: "resume_session",
			productCookie: PRODUCT_COOKIE,
			requireSameOriginStart: true,
			redirectPath: "/organizations",
			request: new Request(
				"https://tedix.os.tedix.dev/auth/session-broker/start",
				{
					headers: { "Sec-Fetch-Site": "cross-site" },
				},
			),
			surface: "os",
			tenantId: null,
		});
		expect(response.status).toBe(403);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(created).toBe(false);
	});

	it("bounce relays only a validated relative redirect, never an operation", async () => {
		const body = await continueProductSessionBroker({
			redirectPath: "/work?tab=mine",
			request: new Request(
				"https://tedix.os.tedix.dev/auth/session-broker/continue?operation=logout&redirect_to=%2Fwork%3Ftab%3Dmine",
				{ headers: { "Sec-Fetch-Site": "cross-site" } },
			),
			startPath: "/auth/session-broker/start",
			surface: "os",
		}).text();
		const href = "/auth/session-broker/start?redirect_to=%2Fwork%3Ftab%3Dmine";
		expect(body).toContain(`content="0; url=${href}"`);
		expect(body).toContain(`href="${href}"`);
		expect(body).not.toContain("operation");
		expect(body).not.toContain("<script");
		expect(() =>
			continueProductSessionBroker({
				redirectPath: "https://attacker.example/",
				request: new Request(
					"https://tedix.os.tedix.dev/auth/session-broker/continue",
				),
				startPath: "/auth/session-broker/start",
				surface: "os",
			}),
		).toThrow();
	});

	it("exchanges the callback over RPC and writes only a host-only HttpOnly product cookie", async () => {
		const started = await start("issue_session");
		const correlation = started.headers.getSetCookie()[0]!.split(";")[0]!;
		let exchange: ExchangeSessionBrokerCodeInput | null = null;
		const response = await finishProductSessionBroker({
			broker: broker({
				async exchangeCode(input) {
					exchange = input;
					return {
						expiresAt: Math.floor(Date.now() / 1000) + 600,
						kind: "session",
						sessionJwt: "broker-session-jwt",
						subject: "user-1",
						tenantId: "tenant-1",
					};
				},
			}),
			correlationCookie: CORRELATION_COOKIE,
			productCookie: PRODUCT_COOKIE,
			request: new Request(
				`https://tedix.os.tedix.dev/auth/session-broker/callback?intent=${INTENT}&code=${CODE}`,
				{ headers: { Cookie: correlation } },
			),
			surface: "os",
		});
		expect(exchange).toMatchObject({
			code: CODE,
			intentId: INTENT,
			targetOrigin: "https://tedix.os.tedix.dev",
			tenantId: "tenant-1",
		});
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("/organizations");
		const cookies = response.headers.getSetCookie().join("\n");
		expect(cookies).toContain(`${PRODUCT_COOKIE}=broker-session-jwt`);
		expect(cookies).toContain("HttpOnly");
		const productCookie = response.headers
			.getSetCookie()
			.find((cookie) => cookie.startsWith(`${PRODUCT_COOKIE}=`));
		expect(productCookie).not.toContain("Domain=");
		expect(cookies).not.toContain("DS=");
		expect(response.headers.get("cache-control")).toBe("no-store");
	});

	it("passes known broker error codes and replaces any other text", async () => {
		const finish = async (error: string) => {
			const started = await start("resume_session");
			const correlation = started.headers.getSetCookie()[0]!.split(";")[0]!;
			const response = await finishProductSessionBroker({
				broker: broker(),
				correlationCookie: CORRELATION_COOKIE,
				productCookie: PRODUCT_COOKIE,
				request: new Request(
					`https://tedix.os.tedix.dev/auth/session-broker/callback?intent=${INTENT}&error=${encodeURIComponent(error)}`,
					{ headers: { Cookie: correlation } },
				),
				surface: "os",
			});
			return response.headers.get("location");
		};
		expect(await finish("reauth_required")).toBe(
			"/login?error=reauth_required",
		);
		expect(await finish("Your account is locked, call +1 555 0100")).toBe(
			"/login?error=invalid_request",
		);
	});

	it("rejects a callback without the matching correlation before RPC", async () => {
		let exchanged = false;
		const response = await finishProductSessionBroker({
			broker: broker({
				async exchangeCode() {
					exchanged = true;
					return { kind: "logout" };
				},
			}),
			correlationCookie: CORRELATION_COOKIE,
			productCookie: PRODUCT_COOKIE,
			request: new Request(
				`https://tedix.os.tedix.dev/auth/session-broker/callback?intent=${INTENT}&code=${CODE}`,
			),
			surface: "os",
		});
		expect(exchanged).toBe(false);
		expect(response.headers.get("location")).toBe(
			"/login?error=invalid_request",
		);
		expect(
			response.headers
				.getSetCookie()
				.some((cookie) => cookie.startsWith(`${PRODUCT_COOKIE}=;`)),
		).toBe(true);
	});
});

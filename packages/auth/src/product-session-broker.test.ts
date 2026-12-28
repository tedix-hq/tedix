import { describe, expect, it, vi } from "vite-plus/test";
import type { SessionBrokerRpc } from "./session-broker";
import {
	continueProductSessionBroker,
	finishProductSessionBroker,
	startProductSessionBroker,
} from "./product-session-broker";

const PRODUCT_COOKIE = "__Host-tedix-os-session" as const;
const CORRELATION_COOKIE = "__Host-tedix-os-broker" as const;
const INTENT = "intent_123456789012345678901234";
const CODE = "code_12345678901234567890123456";

function broker() {
	return {
		createIntent: vi.fn<SessionBrokerRpc["createIntent"]>(async () => ({
			authorizeUrl: `https://auth.tedix.dev/tedix/session/authorize?intent=${INTENT}`,
			expiresAt: Math.floor(Date.now() / 1000) + 60,
			intentId: INTENT,
		})),
		exchangeCode: vi.fn<SessionBrokerRpc["exchangeCode"]>(async () => ({
			expiresAt: Math.floor(Date.now() / 1000) + 600,
			kind: "session",
			sessionJwt: "broker-session-jwt",
			subject: "user-1",
			tenantId: "tenant-1",
		})),
	};
}

async function start(
	rpc: SessionBrokerRpc,
	fetchSite = "same-origin",
	silent?: true,
) {
	return startProductSessionBroker({
		broker: rpc,
		correlationCookie: CORRELATION_COOKIE,
		operation: "issue_session",
		productCookie: PRODUCT_COOKIE,
		requireSameOriginStart: true,
		redirectPath: "/organizations?view=all",
		silent,
		request: new Request(
			"https://tedix.os.tedix.dev/auth/session-broker/start",
			{
				headers: { "Sec-Fetch-Site": fetchSite },
			},
		),
		surface: "os",
		tenantId: "tenant-1",
	});
}

describe("product session broker handoff", () => {
	it("rejects a cross-site start before creating an intent", async () => {
		const rpc = broker();
		const response = await start(rpc, "cross-site");
		expect(response.status).toBe(403);
		expect(rpc.createIntent).not.toHaveBeenCalled();
	});

	it("relays the deep link without carrying a logout operation through the bounce", async () => {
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
		expect(body).not.toContain("operation");
	});

	it("binds the exchange to the product and writes a host-only HttpOnly session", async () => {
		const rpc = broker();
		const started = await start(rpc);
		const correlation = started.headers.getSetCookie()[0]!.split(";")[0]!;
		const response = await finishProductSessionBroker({
			broker: rpc,
			correlationCookie: CORRELATION_COOKIE,
			productCookie: PRODUCT_COOKIE,
			request: new Request(
				`https://tedix.os.tedix.dev/auth/session-broker/callback?intent=${INTENT}&code=${CODE}`,
				{ headers: { Cookie: correlation } },
			),
			surface: "os",
		});
		expect(rpc.exchangeCode).toHaveBeenCalledWith(
			expect.objectContaining({
				code: CODE,
				intentId: INTENT,
				targetOrigin: "https://tedix.os.tedix.dev",
				tenantId: "tenant-1",
			}),
		);
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("/organizations?view=all");
		const cookies = response.headers.getSetCookie();
		const productCookie = cookies.find((cookie) =>
			cookie.startsWith(`${PRODUCT_COOKIE}=`),
		);
		expect(productCookie).toContain("; HttpOnly");
		expect(productCookie).not.toMatch(/;\s*Domain=/i);
		expect(cookies).not.toContainEqual(expect.stringMatching(/^DS=/));
		expect(response.headers.get("cache-control")).toBe("no-store");
	});

	it("passes known broker error codes and replaces any other text", async () => {
		const rpc = broker();
		const started = await start(rpc);
		const correlation = started.headers.getSetCookie()[0]!.split(";")[0]!;
		const finish = async (error: string) => {
			const response = await finishProductSessionBroker({
				broker: rpc,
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

	it("returns a failed silent attempt to the page that asked", async () => {
		const rpc = broker();
		const started = await start(rpc, "same-origin", true);
		expect(rpc.createIntent).toHaveBeenCalledWith(
			expect.objectContaining({ silent: true }),
		);
		const response = await finishProductSessionBroker({
			broker: rpc,
			correlationCookie: CORRELATION_COOKIE,
			failureRedirectPath: "/",
			productCookie: PRODUCT_COOKIE,
			request: new Request(
				`https://tedix.os.tedix.dev/auth/session-broker/callback?intent=${INTENT}&error=reauth_required`,
				{
					headers: {
						Cookie: started.headers.getSetCookie()[0]!.split(";")[0]!,
					},
				},
			),
			surface: "os",
		});
		expect(response.headers.get("location")).toBe(
			"/organizations?view=all&error=reauth_required",
		);
	});

	it("rejects a callback without the matching correlation before RPC", async () => {
		const rpc = broker();
		const response = await finishProductSessionBroker({
			broker: rpc,
			correlationCookie: CORRELATION_COOKIE,
			productCookie: PRODUCT_COOKIE,
			request: new Request(
				`https://tedix.os.tedix.dev/auth/session-broker/callback?intent=${INTENT}&code=${CODE}`,
			),
			surface: "os",
		});
		expect(rpc.exchangeCode).not.toHaveBeenCalled();
		expect(response.headers.get("location")).toBe(
			"/login?error=started_elsewhere",
		);
		expect(
			response.headers
				.getSetCookie()
				.some((cookie) => cookie.startsWith(`${PRODUCT_COOKIE}=;`)),
		).toBe(true);
	});
});

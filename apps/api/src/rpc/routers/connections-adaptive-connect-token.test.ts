import { createRouterClient } from "@orpc/server";
import * as providers from "@tedix/auth/connection-providers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { userContext } from "../test-context";
import { resolveAdaptiveConnectUserToken } from "./connections/connection-tenant-resolution";
import { adaptiveConnect } from "./connections/provider-management";

afterEach(() => vi.restoreAllMocks());

it("keeps Adaptive Connect upstream error details out of the response", async () => {
	const upstreamMessage = "Descope internal error";
	vi.spyOn(providers, "getAdaptiveConnectUrl").mockRejectedValue(
		new Error(upstreamMessage),
	);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const client = createRouterClient(
		{ adaptiveConnect },
		{
			context: userContext({
				permissions: ["integrations:manage"],
				headers: { Cookie: "DS=eyJsession" },
			}),
		},
	);

	await expect(
		client.adaptiveConnect({
			appId: "example",
			redirectUrl: "https://app.example.com/callback",
			scopes: ["read"],
		}),
	).rejects.toMatchObject({
		code: "BAD_GATEWAY",
		message: "Could not start connecting example. Try again.",
	});
	expect(log).toHaveBeenCalledWith(
		"[Connections] Adaptive Connect failed",
		expect.objectContaining({ message: upstreamMessage }),
	);
});

/**
 * Descope's Adaptive Connect is called as `Bearer {projectId}:{userToken}` and
 * must act AS the user, so these handlers need that user's own session JWT.
 *
 * Bearer callers (Tedix OS, the CLI) send it in `Authorization`. The dashboard
 * is broker-only and sends no bearer at all — it authenticates with the `DS`
 * cookie, which carries the same JWT. Without the cookie fallback every OAuth
 * Connect button in the dashboard fails.
 */
describe("resolveAdaptiveConnectUserToken", () => {
	const headers = (init: Record<string, string>) => new Headers(init);

	it("prefers the bearer over the cookie when both are present", () => {
		expect(
			resolveAdaptiveConnectUserToken(
				headers({ Authorization: "Bearer eyJbearer", Cookie: "DS=eyJcookie" }),
			),
		).toBe("eyJbearer");
	});

	// A non-JWT value must not reach Descope as a credential — the caller raises
	// its own 401 on null instead of letting the connect call fail opaquely.
	it("rejects a bearer that is not JWT-shaped, and does not fall through to a bad cookie", () => {
		expect(
			resolveAdaptiveConnectUserToken(
				headers({ Authorization: "Bearer sk_not_a_jwt" }),
			),
		).toBeNull();
	});

	it("falls back to the cookie when the bearer is not JWT-shaped", () => {
		expect(
			resolveAdaptiveConnectUserToken(
				headers({
					Authorization: "Bearer sk_not_a_jwt",
					Cookie: "DS=eyJcookie",
				}),
			),
		).toBe("eyJcookie");
	});

	it("rejects a DS cookie that is not JWT-shaped", () => {
		expect(
			resolveAdaptiveConnectUserToken(headers({ Cookie: "DS=not_a_jwt" })),
		).toBeNull();
	});
});

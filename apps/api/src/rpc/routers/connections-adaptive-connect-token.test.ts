import { createRouterClient } from "@orpc/server";
import * as adaptiveConnection from "@tedix/auth/connection-adaptive-connect";
import * as providerQueries from "@tedix/db/queries/connection-providers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { userContext } from "../test-context";
import { adaptiveConnect } from "./connections/adaptive-connect";
import { initiateConnection } from "./connections/connection-initiate";
import {
	resolveAdaptiveConnectUserToken,
	resolveConnectionConsentScopes,
} from "./connections/connection-tenant-resolution";
import * as references from "./connections/provider-references";
import * as registration from "./connections/provider-registration";

const GMAIL_READ = "https://www.googleapis.com/auth/gmail.readonly";

afterEach(() => vi.restoreAllMocks());

it("keeps Adaptive Connect upstream error details out of the response", async () => {
	const upstreamMessage = "Descope internal error";
	vi.spyOn(adaptiveConnection, "getAdaptiveConnectUrl").mockRejectedValue(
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

it("keeps connection initiation diagnostics in the server log", async () => {
	const upstreamMessage = "Descope internal error";
	const claims = { iss: "https://issuer.example", aud: ["test"], exp: 1 };
	const token = `eyJhbGciOiJIUzI1NiJ9.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.test`;
	vi.spyOn(references, "collectReferencedProviders").mockResolvedValue({
		references: new Map(),
		complete: true,
		personalAccountReferences: new Map(),
		personalOnlyApps: new Map(),
		accountScopes: new Map(),
		ids: new Set(["example"]),
		credentialProfiles: new Map(),
		connectionScopes: new Map(),
		toolCapabilities: new Map(),
		toolCapabilitiesComplete: new Map(),
	});
	vi.spyOn(registration, "loadExistingStaticOAuthProvider").mockResolvedValue(
		null,
	);
	vi.spyOn(adaptiveConnection, "getAdaptiveConnectUrl").mockRejectedValue(
		new Error(upstreamMessage),
	);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const client = createRouterClient(
		{ initiateConnection },
		{
			context: userContext({
				permissions: ["apps:read"],
				headers: { Cookie: `DS=${token}` },
			}),
		},
	);

	await expect(
		client.initiateConnection({ appId: "example", scopes: ["read"] }),
	).rejects.toMatchObject({
		code: "BAD_GATEWAY",
		message: "Could not start connecting example. Try again.",
	});
	expect(log).toHaveBeenCalledWith(
		"[Connections] Adaptive Connect failed",
		expect.objectContaining({
			message: upstreamMessage,
			tokenShape: {
				iss: claims.iss,
				aud: claims.aud,
				expired: true,
				expiresInSeconds: expect.any(Number),
			},
		}),
	);
});

it.each([
	{ source: "caller", requestedScopes: [GMAIL_READ] },
	{ source: "installed tools", requestedScopes: undefined },
])(
	"adds Google profile to consent scopes chosen by the $source",
	async ({ requestedScopes }) => {
		vi.spyOn(references, "collectReferencedProviders").mockResolvedValue({
			references: new Map(),
			complete: true,
			personalAccountReferences: new Map(),
			personalOnlyApps: new Map(),
			accountScopes: new Map(),
			ids: new Set(["google-gmail"]),
			credentialProfiles: new Map([
				[
					"google-gmail",
					{
						scopeGroups: [
							{
								id: "identity",
								label: "Identity",
								scopes: ["openid", "email", "profile"],
							},
						],
					},
				],
			]),
			connectionScopes: new Map([["google-gmail", [GMAIL_READ]]]),
			toolCapabilities: new Map(),
			toolCapabilitiesComplete: new Map(),
		});
		vi.spyOn(providerQueries, "listConnectionProviders").mockResolvedValue([]);

		await expect(
			resolveConnectionConsentScopes({
				db: userContext({}).db,
				orgId: "org-1",
				providerId: "google-gmail",
				requestedScopes,
			}),
		).resolves.toEqual(["openid", "email", "profile", GMAIL_READ]);
	},
);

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

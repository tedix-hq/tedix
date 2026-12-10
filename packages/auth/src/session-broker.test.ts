import { describe, expect, it } from "vite-plus/test";

import {
	assertExchangeSessionBrokerCodeInput,
	assertSessionBrokerIntent,
	assertSessionBrokerRedirectPath,
	type SessionBrokerContractError,
	type SessionBrokerIntent,
} from "./session-broker";

const NOW = 1_800_000_000;
const INTENT_ID = "request_1234567890abcdefghij";
const CODE = "code_1234567890abcdefghijkl";
const STATE_HASH = `sha256-${"a".repeat(43)}`;

function intent(
	overrides: Partial<SessionBrokerIntent> = {},
): SessionBrokerIntent {
	return {
		callbackPath: "/auth/session-broker/callback",
		expiresAt: NOW + 60,
		intentId: INTENT_ID,
		issuedAt: NOW,
		operation: "issue_session",
		redirectPath: "/workspace/workspace-1",
		stateHash: STATE_HASH,
		surface: "os",
		targetOrigin: "https://tedix.os.tedix.dev",
		tenantId: "org_tedix",
		version: 1,
		...overrides,
	};
}

function expectCode(
	fn: () => unknown,
	code: SessionBrokerContractError["code"],
) {
	expect(fn).toThrow(expect.objectContaining({ code }));
}

describe("session broker contract", () => {
	it("binds named OAuth intents to their initiating user and opaque account selector", () => {
		const named = intent({
			operation: "outbound_connect",
			outboundAppId: "microsoft",
			tenantId: null,
			outboundUserId: "alice",
			outboundExternalIdentifier: "tedix_11111111-1111-4111-8111-111111111111",
			outboundScopes: ["Mail.Read"],
		});
		expect(() => assertSessionBrokerIntent(named, NOW)).not.toThrow();
		expect(() =>
			assertSessionBrokerIntent({ ...named, tenantId: "org_tedix" }, NOW),
		).not.toThrow();
		for (const invalid of [
			{ ...named, tenantId: "invalid tenant" },
			{ ...named, outboundUserId: undefined },
			{ ...named, outboundExternalIdentifier: "Personal" },
			{ ...named, operation: "issue_session" },
			{ ...named, outboundScopes: [123] },
		]) {
			expect(() =>
				assertSessionBrokerIntent(
					invalid as unknown as SessionBrokerIntent,
					NOW,
				),
			).toThrow();
		}
	});

	it("rejects an unsafe redirect", () => {
		expectCode(
			() =>
				assertSessionBrokerRedirectPath(
					"/\\evil.example/steal",
					"https://tedix.os.tedix.dev",
				),
			"INVALID_REDIRECT_PATH",
		);
	});

	it("requires the server-side exchange to repeat every security binding", () => {
		expect(
			assertExchangeSessionBrokerCodeInput(
				{
					code: CODE,
					intentId: INTENT_ID,
					stateHash: STATE_HASH,
					targetOrigin: "https://docs.tedix.dev",
					tenantId: "org_tedix",
				},
				"docs",
			),
		).toMatchObject({ tenantId: "org_tedix" });
		expectCode(
			() =>
				assertExchangeSessionBrokerCodeInput(
					{
						code: CODE,
						intentId: INTENT_ID,
						stateHash: STATE_HASH,
						targetOrigin: "https://tedix.os.tedix.dev",
						tenantId: "org_tedix",
					},
					"docs",
				),
			"INVALID_TARGET_ORIGIN",
		);
	});

	it("allows tenantless exchange only when the stored intent is tenantless", () => {
		expect(
			assertExchangeSessionBrokerCodeInput(
				{
					code: CODE,
					intentId: INTENT_ID,
					stateHash: STATE_HASH,
					targetOrigin: "https://docs.tedix.dev",
					tenantId: null,
				},
				"docs",
			),
		).toMatchObject({ tenantId: null });
	});
});

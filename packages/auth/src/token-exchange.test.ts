import { describe, expect, it } from "vite-plus/test";
import {
	actorChain,
	exchangeToken,
	type ExchangeRequest,
	verifyExchangedToken,
} from "./token-exchange";

const now = 1_800_000_000;
const secret = "fictional-test-secret";
const audience = "https://api.tedix.example";

function request(overrides: Partial<ExchangeRequest> = {}): ExchangeRequest {
	return {
		subject: {
			sub: "user:U_example",
			organizationId: "org-example",
			scopes: ["mcp:apps.read", "mcp:work.read", "mcp:work.write"],
			expiresAt: now + 3600,
			jti: "subject-jti",
		},
		actor: "tedi:tedi-example",
		audience,
		allowedAudiences: [audience],
		requestedScopes: ["mcp:work.read"],
		consentedScopes: ["mcp:apps.read", "mcp:work.read"],
		actorEntitlement: ["mcp:work.read", "mcp:work.write"],
		secret,
		now,
		...overrides,
	};
}

describe("internal token exchange", () => {
	it("only narrows scopes: each requested scope must pass every limit", async () => {
		for (const overrides of [
			{ requestedScopes: ["mcp:work.write"] }, // not consented
			{ requestedScopes: ["mcp:apps.read"] }, // outside actor entitlement
			{ requestedScopes: ["mcp:settings.admin"] }, // subject lacks it
			{ toolPolicyScopes: ["mcp:apps.read"] }, // tool policy excludes it
			{ requestedScopes: [] },
			{ requestedScopes: ["*"] },
			{ requestedScopes: ["mcp:*"] },
			{ requestedScopes: ["mcp:work.read", "mcp:work.read"] },
		])
			await expect(exchangeToken(request(overrides))).rejects.toMatchObject({
				code: "invalid_scope",
			});
	});

	it("refuses an unlisted audience, an expired subject and a looping or deep chain", async () => {
		await expect(
			exchangeToken(request({ audience: "https://upstream.example" })),
		).rejects.toMatchObject({ code: "invalid_target" });
		await expect(
			exchangeToken(
				request({
					subject: { ...request().subject, expiresAt: now },
				}),
			),
		).rejects.toMatchObject({ code: "invalid_request" });
		await expect(
			exchangeToken(request({ actor: "user:U_example" })),
		).rejects.toMatchObject({ code: "invalid_request" });
		await expect(
			exchangeToken(
				request({
					subject: {
						...request().subject,
						act: { sub: "service:mcp", act: { sub: "tedi:tedi-example" } },
					},
				}),
			),
		).rejects.toMatchObject({ code: "invalid_request" });
		const deep = {
			sub: "a",
			act: { sub: "b", act: { sub: "c", act: { sub: "d" } } },
		};
		await expect(
			exchangeToken(request({ subject: { ...request().subject, act: deep } })),
		).rejects.toMatchObject({ code: "invalid_request" });
		expect(() => actorChain({ sub: "a", extra: true })).toThrow();
		expect(() => actorChain({ act: { sub: "a" } })).toThrow();
	});

	it("rejects a token for another audience, after expiry, or signed with another key", async () => {
		const { token } = await exchangeToken(request());
		await expect(
			verifyExchangedToken(token, {
				secret,
				audience: "https://other.example",
				now,
			}),
		).rejects.toThrow();
		await expect(
			verifyExchangedToken(token, { secret, audience, now: now + 301 }),
		).rejects.toThrow();
		await expect(
			verifyExchangedToken(token, { secret: "other-secret", audience, now }),
		).rejects.toThrow();
	});
});

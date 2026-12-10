import { describe, expect, it } from "vite-plus/test";
import { payloadCaptureAllowed, redactAndTruncate } from "./payload-capture";

describe("payloadCaptureAllowed (P1.6 consent gate)", () => {
	it("respects platform default-deny (off) for unconsented apps", () => {
		expect(
			payloadCaptureAllowed({ MCP_PAYLOAD_CAPTURE_DEFAULT: "off" }, undefined),
		).toBe(false);
	});
});

describe("redactAndTruncate", () => {
	it("redacts sensitive nested keys and keeps non-sensitive values", () => {
		const { json } = redactAndTruncate({
			query: "shoes",
			authorization: "Bearer abc",
			nested: {
				api_key: "sk_live_123",
				password: "hunter2",
				safeField: "keep-me",
				deeper: { client_secret: "xyz", normal: 5 },
			},
		});
		const parsed = JSON.parse(json);
		expect(parsed.query).toBe("shoes");
		expect(parsed.authorization).toBe("[REDACTED]");
		expect(parsed.nested.api_key).toBe("[REDACTED]");
		expect(parsed.nested.password).toBe("[REDACTED]");
		expect(parsed.nested.safeField).toBe("keep-me");
		expect(parsed.nested.deeper.client_secret).toBe("[REDACTED]");
		expect(parsed.nested.deeper.normal).toBe(5);
	});

	it("redacts secret VALUES passed under innocuous keys", () => {
		const { json } = redactAndTruncate({
			note: "call with Bearer abc123DEF456ghi789",
			jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N",
			stripe: "sk_live_FAKEFAKEFAKEFAKE",
			cf: "cfat-0123456789abcdef0123456789abcdef0123",
			// Assembled so the published source holds no token-shaped literal.
			gh: ["ghp", "0123456789abcdefghij0123"].join("_"),
			webhook: "https://u:p@example.com/hook",
		});
		const parsed = JSON.parse(json) as Record<string, string>;
		expect(parsed.note).toContain("[REDACTED]");
		expect(parsed.note).not.toContain("abc123DEF456ghi789");
		expect(parsed.jwt).toBe("[REDACTED]");
		expect(parsed.stripe).toContain("[REDACTED]");
		expect(parsed.stripe).not.toContain("sk_live_FAKE");
		expect(parsed.cf).toContain("[REDACTED]");
		expect(parsed.cf).not.toContain("cfat-");
		expect(parsed.gh).toContain("[REDACTED]");
		expect(parsed.gh).not.toContain("ghp_");
		// URL basic-auth: scheme kept, user:pass@ redacted.
		expect(parsed.webhook).toBe("https://[REDACTED]@example.com/hook");
	});
});

import { describe, expect, it } from "vite-plus/test";
import { redactRequestLogMessage } from "./request-log-redaction";

describe("redactRequestLogMessage", () => {
	it("removes OAuth callback query values while retaining the route", () => {
		expect(
			redactRequestLogMessage(
				"--> GET /oauth/mcp/callback?code=secret-code&state=sealed-state&iss=https%3A%2F%2Fmcp.cloudflare.com 302 5ms",
			),
		).toBe("--> GET /oauth/mcp/callback?[query-redacted] 302 5ms");
	});

	it("removes OIDC code and state from logs", () => {
		expect(
			redactRequestLogMessage(
				"--> GET /auth/oidc/callback?code=secret&state=secret 302 5ms",
			),
		).toBe("--> GET /auth/oidc/callback?[query-redacted] 302 5ms");
	});
});

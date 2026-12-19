import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	DEFAULT_CIMD_DOMAIN_POLICIES,
	hardenDescopeMcpServerRegistration,
} from "./aih-mcp-server";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const env = {
	DESCOPE_PROJECT_ID: "P123",
};

describe("AIH MCP server registration hardening", () => {
	it("hardens DCR to NOT inherit approved scopes and honors DCR opt-out", () => {
		const hardened = hardenDescopeMcpServerRegistration(
			{
				id: "server-id",
				name: "Tedix Unified",
				dynamicRegistration: {
					// Explicit opt-out: caller prefers CIMD as primary.
					enabled: false,
					flowId: "sign-up-or-in",
					disableApprovedScopesAsDefault: false,
				},
			},
			env,
		);

		expect(hardened.dynamicRegistration).toEqual({
			// Opt-out preserved.
			enabled: false,
			flowId: "sign-up-or-in",
			// Least-privilege: DCR clients no longer auto-inherit the approved envelope.
			disableApprovedScopesAsDefault: true,
		});
		expect(hardened.cimdSettings).toEqual({
			enabled: true,
			domainPolicies: {
				policies: DEFAULT_CIMD_DOMAIN_POLICIES,
			},
		});
		expect(hardened.loginPageURL).toBe("https://os.tedix.dev/oauth/consent");
	});

	it("never lets Descope skip the consent screen that records the organization choice", () => {
		expect(
			hardenDescopeMcpServerRegistration(
				{ id: "server-id", name: "Tedix Connect", skipConsentScreen: true },
				env,
			).skipConsentScreen,
		).toBe(false);
	});
});

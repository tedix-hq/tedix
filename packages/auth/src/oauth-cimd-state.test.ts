import { Buffer } from "node:buffer";
import { describe, expect, it } from "vite-plus/test";
import {
	openOutboundMcpOAuthState,
	OUTBOUND_MCP_OAUTH_STATE_TTL_SECONDS,
	sealOutboundMcpOAuthState,
} from "./oauth-cimd-state.ts";

const transaction = {
	appId: "provider",
	organizationId: "00000000-0000-4000-8000-000000000001",
	tenantId: "org_tedix",
	grantedBy: "user_1",
	expectedIssuer: "https://auth.example.com",
	issSupported: true,
	tokenUrl: "https://auth.example.com/token",
	resource: "https://mcp.example.com/mcp",
	redirectUrl: "https://os.tedix.dev/oauth/callback",
	codeVerifier: "v".repeat(43),
	scopes: ["mcp:tools"],
};

describe("outbound MCP CIMD OAuth state", () => {
	it("rejects tampering, the wrong secret, and expiry", async () => {
		const sealed = await sealOutboundMcpOAuthState(transaction, "secret", 100);
		// Flip the first ciphertext byte after the 12-byte IV. Changing only the
		// last base64url character can alter padding bits without changing bytes.
		const tamperedBytes = Buffer.from(sealed, "base64url");
		tamperedBytes[12] ^= 1;
		const tampered = tamperedBytes.toString("base64url");
		await expect(
			openOutboundMcpOAuthState(tampered, "secret", 101),
		).rejects.toThrow("Invalid or expired OAuth state");
		await expect(
			openOutboundMcpOAuthState(sealed, "wrong", 101),
		).rejects.toThrow("Invalid or expired OAuth state");
		await expect(
			openOutboundMcpOAuthState(
				sealed,
				"secret",
				100 + OUTBOUND_MCP_OAUTH_STATE_TTL_SECONDS,
			),
		).rejects.toThrow("Invalid or expired OAuth state");
	});
});

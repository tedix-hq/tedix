import { describe, expect, it } from "bun:test";
import {
	readAgentHostProfile,
	revokeAgentHostGrants,
} from "./agent-host-grant";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";

const token = (revision: string, aud = TEDIX_CONNECT_MCP_URL) =>
	`e30.${Buffer.from(JSON.stringify({ aud, token_type: "access_token", dci: "shared-consent", tedixConsentRevision: revision })).toString("base64url")}.signature`;

describe("checking an agent's Tedix account", () => {
	it("refuses ambiguous or changed credentials rather than reporting the wrong account", async () => {
		const credential = (name: string) => ({
			accessToken: token(name),
			refreshToken: "private-refresh",
		});
		let stored = credential("before");
		const store = { read: () => stored, write: () => {} };
		await expect(
			readAgentHostProfile("devin", {
				stores: [store, { read: () => credential("other"), write: () => {} }],
				fetcher: async () => {
					throw new Error("Must not call with an ambiguous sign-in");
				},
			}),
		).rejects.toThrow("Could not identify one Tedix sign-in");
		await expect(
			readAgentHostProfile("opencode", {
				stores: [store],
				fetcher: async (_url, init) => {
					const request = JSON.parse(String(init?.body));
					if (request.method === "tools/call") stored = credential("after");
					return Response.json({
						jsonrpc: "2.0",
						id: request.id,
						result:
							request.method === "server/discover"
								? { supportedVersions: ["2026-07-28"] }
								: {
										structuredContent: { id: "old", email: "old@example.com" },
									},
					});
				},
			}),
		).rejects.toThrow("sign-in in opencode changed");
	});
});

describe("removing one agent's stored Tedix sign-in", () => {
	it("keeps local credentials when the server fails or a concurrent renewal changes the token", async () => {
		for (const renew of [false, true]) {
			let stored = { access_token: token("install"), refresh_token: "before" };
			let writes = 0;
			await expect(
				revokeAgentHostGrants("devin", {
					stores: [
						{
							read: () => stored,
							write: () => {
								writes++;
							},
						},
					],
					fetcher: async () => {
						if (renew) stored = { ...stored, refresh_token: "renewed" };
						return renew
							? Response.json({ revoked: true })
							: new Response(null, { status: 503 });
					},
				}),
			).rejects.toThrow("connection was kept");
			expect(writes).toBe(0);
		}
	});
});

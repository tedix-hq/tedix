import { describe, expect, it, vi } from "vite-plus/test";
import { exportJWK, generateKeyPair } from "jose";
import { createPersonalAgentClient } from "./personal-agent-client";
import {
	SIMULATED_PERSONAL_AGENT_IDENTITIES,
	type PersonalAgentIdentity,
} from "./personal-agent-client-identity";
import { createPersonalAgentSessionVerifier } from "./personal-agent-session";

const clientId = "https://agent.example/agent.json";
const company = "https://company.example";
const mcpUrl = "https://mcp.example.com/mcp";
const now = 1_800_000_000;

const discoveryDocument = {
	protocol_version: "1.0",
	organization: { name: "Example Company", domain: "company.example" },
	auth: { disabled: true },
	agent: {
		protocols: [
			{
				type: "poppy",
				endpoint: "https://mcp.example.com/mcp/poppy/conversations",
				description: "Company agent",
			},
		],
	},
	apis: [{ type: "mcp", url: mcpUrl, description: "Shared work" }],
};

async function fixture() {
	const root = await generateKeyPair("ES256", { extractable: true });
	const rootJwk = await exportJWK(root.privateKey);
	let clock = now * 1000;
	const fetchFn = vi.fn(async (url: string, _init?: RequestInit) => {
		if (url === clientId)
			return Response.json({
				client_id: clientId,
				jwks_uri: "https://agent.example/jwks.json",
			});
		if (url === "https://agent.example/jwks.json")
			return Response.json({ keys: [] });
		if (url === `${company}/.well-known/poppy.json`)
			return Response.json(discoveryDocument);
		return new Response("not found", { status: 404 });
	});
	// The verifier fetches the client's published keys; serve the real public
	// JWK once the client has loaded its key material.
	const verifierFetch = vi.fn(async (url: string, init?: RequestInit) => {
		if (url === "https://agent.example/jwks.json") {
			const jwks = await client.jwks();
			return Response.json(jwks);
		}
		return fetchFn(url, init);
	});
	const client = createPersonalAgentClient({
		clientId,
		signingKey: rootJwk,
		fetchFn,
		now: () => clock,
	});
	const verify = createPersonalAgentSessionVerifier({
		fetchFn: verifierFetch,
		now: () => clock,
	});
	return {
		client,
		verify,
		rootJwk,
		fetchFn,
		verifierFetch,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

async function signedRequest(
	f: Awaited<ReturnType<typeof fixture>>,
	identity: PersonalAgentIdentity,
	url = `${mcpUrl}?page=2`,
	method = "POST",
) {
	const headers = await f.client.sessionHeaders({
		audience: `https://${discoveryDocument.organization.domain}`,
		url,
		method,
		identity,
	});
	return new Request(url, { method, headers });
}

describe("personal agent client", () => {
	it("binds htu to the URL without its query and rejects a mismatched audience", async () => {
		const f = await fixture();
		const identity = SIMULATED_PERSONAL_AGENT_IDENTITIES[0]!;
		const request = await signedRequest(f, identity);
		await expect(
			f.verify({ request, audience: "https://other.example" }),
		).rejects.toMatchObject({ code: "invalid_session" });
		await expect(
			f.verify({ request, audience: "https://company.example" }),
		).resolves.toMatchObject({ clientId });
	});
});

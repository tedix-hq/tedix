import { describe, expect, it, vi } from "vite-plus/test";
import {
	calculateJwkThumbprint,
	exportJWK,
	generateKeyPair,
	SignJWT,
} from "jose";
import { createPersonalAgentSessionVerifier } from "./personal-agent-session";

const clientId = "https://agent.example/agent.json";
const audience = "https://company.example";
const resource = "https://api.example/mcp";
const now = 1_800_000_000;

async function fixture() {
	const root = await generateKeyPair("ES256", { extractable: true });
	const delegated = await generateKeyPair("ES256", { extractable: true });
	const rootJwk = {
		...(await exportJWK(root.publicKey)),
		kid: "root",
		alg: "ES256",
	};
	const delegatedJwk = await exportJWK(delegated.publicKey);
	const kid = await calculateJwkThumbprint(delegatedJwk);
	const fetchFn = vi.fn(async (url: string) =>
		Response.json(
			url === clientId
				? { client_id: clientId, jwks_uri: "https://agent.example/jwks.json" }
				: { keys: [rootJwk] },
		),
	);
	const verify = createPersonalAgentSessionVerifier({
		fetchFn,
		now: () => now * 1000,
	});
	async function token(
		p: {
			claims?: Record<string, unknown>;
			grantIssuedAt?: number;
		} = {},
	) {
		const delegation = await new SignJWT({
			iss: clientId,
			iat: p.grantIssuedAt ?? now,
			exp: now + 3600,
			jti: "grant-1",
			cnf: { jwk: delegatedJwk },
		})
			.setProtectedHeader({
				alg: "ES256",
				typ: "poppy-delegation+jwt",
				kid: "root",
			})
			.sign(root.privateKey);
		return new SignJWT({
			iss: clientId,
			aud: audience,
			sid: "session-1",
			sub: "user-1",
			htm: "GET",
			htu: resource,
			iat: now,
			jti: "request-1",
			...p.claims,
		})
			.setProtectedHeader({
				alg: "ES256",
				typ: "poppy-session+jwt",
				kid,
				poppy_dlg: delegation,
			})
			.sign(delegated.privateKey);
	}
	function request(jwt: string, headers: Record<string, string> = {}) {
		return new Request(`${resource}?page=2`, {
			headers: { "Poppy-Version": "1.0", "Poppy-Session": jwt, ...headers },
		});
	}
	return { verify, fetchFn, token, request };
}

describe("personal agent Session verification", () => {
	it("accepts a delegation issued at the clock-skew limit", async () => {
		const f = await fixture();
		const jwt = await f.token({ grantIssuedAt: now + 60 });
		await expect(
			f.verify({ request: f.request(jwt), audience }),
		).resolves.toMatchObject({ clientId });
	});

	it("rejects a delegation issued beyond the clock-skew limit", async () => {
		const f = await fixture();
		const jwt = await f.token({ grantIssuedAt: now + 61 });
		await expect(
			f.verify({ request: f.request(jwt), audience }),
		).rejects.toMatchObject({ code: "invalid_session" });
	});

	it("accepts either company audience and rejects a different issuer", async () => {
		const f = await fixture();
		const issuer = "https://api.example/poppy/issuer/org-company";
		for (const aud of [audience, issuer]) {
			await expect(
				f.verify({
					request: f.request(await f.token({ claims: { aud } })),
					audience: [issuer, audience],
				}),
			).resolves.toMatchObject({ clientId });
		}
		await expect(
			f.verify({
				request: f.request(
					await f.token({
						claims: { aud: "https://api.example/poppy/issuer/org-other" },
					}),
				),
				audience: [issuer, audience],
			}),
		).rejects.toMatchObject({ code: "invalid_session" });
	});
	it("rejects a forged Session signature", async () => {
		const f = await fixture();
		const parts = (await f.token()).split(".");
		parts[2] = `${parts[2]!.startsWith("A") ? "B" : "A"}${parts[2]!.slice(1)}`;
		await expect(
			f.verify({ request: f.request(parts.join(".")), audience }),
		).rejects.toMatchObject({ code: "invalid_session" });
	});
	it("binds ath to a separately validated token and its client", async () => {
		const f = await fixture();
		const value = "fictional-access-token";
		const ath = Buffer.from(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
		).toString("base64url");
		const request = f.request(await f.token({ claims: { ath } }), {
			Authorization: `Bearer ${value}`,
		});
		await expect(
			f.verify({ request, audience, accessToken: { value, clientId } }),
		).resolves.toMatchObject({ clientId });
		await expect(
			f.verify({
				request,
				audience,
				accessToken: { value, clientId: "other-client" },
			}),
		).rejects.toMatchObject({ code: "invalid_session" });
		await expect(f.verify({ request, audience })).rejects.toMatchObject({
			code: "invalid_session",
		});
	});
	it.each([
		[
			"oversized metadata",
			Response.json({
				client_id: clientId,
				jwks_uri: "https://agent.example/jwks.json",
				client_name: "x".repeat(64 * 1024),
			}),
		],
		[
			"a metadata redirect",
			new Response(null, {
				status: 302,
				headers: { Location: "https://redirect.example/agent.json" },
			}),
		],
		[
			"metadata pointing to keys on another host",
			Response.json({
				client_id: clientId,
				jwks_uri: "https://other.example/jwks",
			}),
		],
	])("rejects %s without fetching a second URL", async (_case, response) => {
		const f = await fixture();
		f.fetchFn.mockResolvedValueOnce(response);
		await expect(
			f.verify({ request: f.request(await f.token()), audience }),
		).rejects.toMatchObject({ code: "invalid_session" });
		expect(f.fetchFn).toHaveBeenCalledTimes(1);
	});
});

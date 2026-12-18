import { describe, expect, it, vi } from "vite-plus/test";
import {
	calculateJwkThumbprint,
	exportJWK,
	generateKeyPair,
	SignJWT,
	type JWK,
} from "jose";
import { createPersonalAgentSessionVerifier } from "./personal-agent-session";

const clientId = "https://agent.example/agent.json";
const audience = "https://company.example";
const resource = "https://api.example/mcp";
const now = 1_800_000_000;

async function fixture(algorithm = "ES256") {
	const root = await generateKeyPair(algorithm, { extractable: true });
	const delegated = await generateKeyPair("ES256", { extractable: true });
	const rootJwk = {
		...(await exportJWK(root.publicKey)),
		kid: "root",
		alg: algorithm,
	};
	const delegatedJwk = await exportJWK(delegated.publicKey);
	const kid = await calculateJwkThumbprint(delegatedJwk);
	let clock = now * 1000;
	const fetchFn = vi.fn(async (url: string, _init?: RequestInit) =>
		Response.json(
			url === clientId
				? { client_id: clientId, jwks_uri: "https://agent.example/jwks.json" }
				: { keys: [rootJwk] },
		),
	);
	const verify = createPersonalAgentSessionVerifier({
		fetchFn,
		now: () => clock,
	});
	async function token(
		p: {
			claims?: Record<string, unknown>;
			header?: Record<string, unknown>;
			grant?: Record<string, unknown>;
			grantHeader?: Record<string, unknown>;
			key?: JWK;
			rotate?: boolean;
		} = {},
	) {
		const signer = p.rotate
			? await generateKeyPair("ES256", { extractable: true })
			: delegated;
		const signerJwk = p.rotate
			? await exportJWK(signer.publicKey)
			: delegatedJwk;
		const delegation = await new SignJWT({
			iss: clientId,
			iat: now,
			exp: now + 3600,
			jti: "grant-1",
			cnf: { jwk: p.key ?? signerJwk },
			...p.grant,
		})
			.setProtectedHeader({
				alg: algorithm,
				typ: "poppy-delegation+jwt",
				kid: "root",
				...p.grantHeader,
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
				kid: p.rotate ? await calculateJwkThumbprint(signerJwk) : kid,
				poppy_dlg: delegation,
				...p.header,
			})
			.sign(signer.privateKey);
	}
	function request(jwt: string, headers: Record<string, string> = {}) {
		return new Request(`${resource}?page=2`, {
			headers: { "Poppy-Version": "1.0", "Poppy-Session": jwt, ...headers },
		});
	}
	return {
		verify,
		fetchFn,
		token,
		request,
		delegatedJwk,
		rootJwk,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

describe("personal agent Session verification", () => {
	it.each([5, 60])(
		"accepts a delegation issued %i seconds ahead",
		async (offset) => {
			const f = await fixture();
			const jwt = await f.token({ grant: { iat: now + offset } });
			await expect(
				f.verify({ request: f.request(jwt), audience }),
			).resolves.toMatchObject({ clientId });
		},
	);

	it.each([61, 120])(
		"rejects a delegation issued %i seconds ahead",
		async (offset) => {
			const f = await fixture();
			const jwt = await f.token({ grant: { iat: now + offset } });
			await expect(
				f.verify({ request: f.request(jwt), audience }),
			).rejects.toMatchObject({ code: "invalid_session" });
		},
	);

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
	it("bounds metadata size, blocks private URLs and refuses redirects", async () => {
		for (const response of [
			new Response("x".repeat(65537)),
			new Response(null, {
				status: 302,
				headers: { Location: "https://redirect.example/agent.json" },
			}),
			Response.json({
				client_id: clientId,
				jwks_uri: "https://127.0.0.1/jwks",
			}),
			Response.json({
				client_id: clientId,
				jwks_uri: "https://other.example/jwks",
			}),
		]) {
			const f = await fixture();
			f.fetchFn.mockImplementation(async () => response);
			await expect(
				f.verify({ request: f.request(await f.token()), audience }),
			).rejects.toMatchObject({ code: "invalid_session" });
			expect(f.fetchFn).toHaveBeenCalledTimes(1);
		}
	});
});

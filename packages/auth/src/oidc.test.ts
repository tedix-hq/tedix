import { describe, it, expect } from "vite-plus/test";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { exchangeOidcCode, readOidcConfig } from "./oidc";

const config = readOidcConfig({
	kind: "oidc",
	issuer: "https://id.example.test/realms/acme",
	clientId: "tedix",
	redirectUri: "https://acme.example.test/auth/oidc/callback",
	scopes: ["openid", "profile"],
	scopeMapping: { profile: ["apps:read"] },
});
type Endpoint = "discovery" | "token" | "keys";
async function fixture(
	claims: Record<string, unknown> = {},
	reshape?: (endpoint: Endpoint, response: Response) => Promise<Response>,
) {
	const { publicKey, privateKey } = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(publicKey)), kid: "fixture" };
	const token = await new SignJWT({ nonce: "nonce", ...claims })
		.setProtectedHeader({ alg: "RS256", kid: "fixture" })
		.setIssuer(config.issuer)
		.setAudience(config.clientId)
		.setSubject("alice")
		.setIssuedAt()
		.setExpirationTime("5m")
		.sign(privateKey);
	const respond = (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith("openid-configuration"))
			return [
				"discovery",
				Response.json({
					issuer: config.issuer,
					authorization_endpoint: "https://id.example.test/authorize",
					token_endpoint: "https://id.example.test/token",
					jwks_uri: "https://id.example.test/keys",
				}),
			] as const;
		if (url.endsWith("/keys"))
			return ["keys", Response.json({ keys: [jwk] })] as const;
		expect(String(init?.body)).toContain("code_verifier=verifier");
		return [
			"token",
			Response.json({ id_token: token, scope: "openid profile admin" }),
		] as const;
	};
	const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
		const [endpoint, response] = respond(input, init);
		return reshape ? reshape(endpoint, response) : response;
	};
	return {
		config,
		code: "code",
		verifier: "verifier",
		nonce: "nonce",
		fetcher,
	};
}
// Valid JSON padded past the 64 KiB cap, so only the size limit can reject it.
async function oversized(response: Response) {
	const body = (await response.json()) as Record<string, unknown>;
	const bytes = new TextEncoder().encode(
		JSON.stringify({ ...body, padding: "x".repeat(70 * 1024) }),
	);
	return new Response(
		new ReadableStream({
			start(controller) {
				for (let i = 0; i < bytes.length; i += 8192)
					controller.enqueue(bytes.slice(i, i + 8192));
				controller.close();
			},
		}),
	);
}
const failures: Record<Endpoint, string> = {
	discovery: "OIDC discovery failed",
	token: "OIDC code exchange failed",
	keys: "OIDC keys unavailable",
};
describe("generic OIDC", () => {
	it("exchanges a valid code for bounded scopes", async () => {
		await expect(exchangeOidcCode(await fixture())).resolves.toMatchObject({
			subject: "alice",
			scopes: ["openid", "profile"],
		});
	});
	for (const target of ["discovery", "token", "keys"] as const) {
		it(`rejects an oversized ${target} body without Content-Length`, async () => {
			const input = await fixture({}, async (endpoint, response) => {
				if (endpoint !== target) return response;
				const big = await oversized(response);
				expect(big.headers.get("Content-Length")).toBeNull();
				return big;
			});
			await expect(exchangeOidcCode(input)).rejects.toThrow(failures[target]);
		});
		it(`rejects a declared oversized ${target} body before reading`, async () => {
			let read = false;
			const input = await fixture({}, async (endpoint, response) => {
				if (endpoint !== target) return response;
				const text = await response.text();
				return new Response(
					new ReadableStream(
						{
							pull(controller) {
								read = true;
								controller.enqueue(new TextEncoder().encode(text));
								controller.close();
							},
						},
						{ highWaterMark: 0 },
					),
					{ headers: { "Content-Length": String(1024 * 1024) } },
				);
			});
			await expect(exchangeOidcCode(input)).rejects.toThrow(failures[target]);
			expect(read).toBe(false);
		});
	}
	it("rejects mismatched nonce and authorized party", async () => {
		await expect(
			exchangeOidcCode(await fixture({ nonce: "attacker" })),
		).rejects.toThrow();
		await expect(
			exchangeOidcCode(await fixture({ azp: "another-client" })),
		).rejects.toThrow();
	});
	it("rejects wrong issuer and audience", async () => {
		const input = await fixture();
		await expect(
			exchangeOidcCode({
				...input,
				config: { ...config, clientId: "another-client" },
			}),
		).rejects.toThrow();
		const fetcher = async () =>
			Response.json({ issuer: "https://evil.example.test" });
		await expect(exchangeOidcCode({ ...input, fetcher })).rejects.toThrow();
	});
	it("requires TLS, openid, and rejects platform grants", () => {
		expect(() =>
			readOidcConfig({ ...config, issuer: "http://127.0.0.1:8080" }),
		).toThrow();
		expect(() =>
			readOidcConfig({ ...config, issuer: "http://127.0.0.1:8080" }, true),
		).not.toThrow();
		expect(() => readOidcConfig({ ...config, scopes: ["profile"] })).toThrow();
		expect(() =>
			readOidcConfig({
				...config,
				scopeMapping: { profile: ["platform:admin"] },
			}),
		).toThrow();
	});
});

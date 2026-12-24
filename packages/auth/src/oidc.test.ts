import { describe, it, expect, vi } from "vite-plus/test";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { discoverOidc, exchangeOidcCode, readOidcConfig } from "./oidc";

const config = readOidcConfig({
	kind: "oidc",
	issuer: "https://id.example.test/realms/acme",
	clientId: "tedix",
	redirectUri: "https://acme.example.test/auth/oidc/callback",
	scopes: ["openid", "profile"],
	scopeMapping: { profile: ["apps:read"] },
});
const metadata = {
	issuer: config.issuer,
	authorization_endpoint: "https://id.example.test/authorize",
	token_endpoint: "https://id.example.test/token",
	jwks_uri: "https://id.example.test/keys",
};
const endpoints = {
	discovery: `${config.issuer}/.well-known/openid-configuration`,
	token: metadata.token_endpoint,
	keys: metadata.jwks_uri,
};
async function fixture(
	claims: Record<string, unknown> = {},
	oversizedEndpoint?: keyof typeof endpoints,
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
	const bodies = {
		discovery: metadata,
		token: { id_token: token, scope: "openid profile admin" },
		keys: { keys: [jwk] },
	};
	const fetcher = vi.fn(
		async (input: string | URL | Request, _init?: RequestInit) => {
			const endpoint = (
				Object.keys(endpoints) as (keyof typeof endpoints)[]
			).find((key) => endpoints[key] === String(input));
			if (!endpoint) throw new Error(`Unexpected OIDC URL: ${String(input)}`);
			const body = bodies[endpoint];
			return endpoint === oversizedEndpoint
				? oversized(body)
				: Response.json(body);
		},
	);
	return {
		config,
		code: "code",
		verifier: "verifier",
		nonce: "nonce",
		fetcher,
	};
}
// Valid JSON padded past the 64 KiB cap, so only the size limit can reject it.
function oversized(body: object) {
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
describe("generic OIDC", () => {
	it("exchanges a valid code for bounded scopes", async () => {
		const input = await fixture();
		await expect(exchangeOidcCode(input)).resolves.toMatchObject({
			subject: "alice",
			scopes: ["openid", "profile"],
		});
		const tokenRequest = input.fetcher.mock.calls.find(
			([url]) => url === metadata.token_endpoint,
		);
		expect(
			new URLSearchParams(String(tokenRequest?.[1]?.body)).get("code_verifier"),
		).toBe(input.verifier);
	});
	for (const target of ["discovery", "token", "keys"] as const) {
		it(`rejects an oversized ${target} body without Content-Length`, async () => {
			await expect(
				exchangeOidcCode(await fixture({}, target)),
			).rejects.toThrow();
		});
	}
	it("rejects a declared oversized body before reading it", async () => {
		const pull = vi.fn(
			(controller: ReadableStreamDefaultController<Uint8Array>) => {
				controller.enqueue(new TextEncoder().encode(JSON.stringify(metadata)));
				controller.close();
			},
		);
		const response = new Response(
			new ReadableStream({ pull }, { highWaterMark: 0 }),
			{
				headers: { "Content-Length": String(1024 * 1024) },
			},
		);
		await expect(discoverOidc(config, async () => response)).rejects.toThrow();
		expect(pull).not.toHaveBeenCalled();
	});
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
			Response.json({ ...metadata, issuer: "https://other.example.test" });
		await expect(discoverOidc(config, fetcher)).rejects.toThrow();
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

import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { describe, expect, it, vi } from "vite-plus/test";
import { createPersonalAgentAssertionVerifier } from "./personal-agent-assertion";

const clientId = "https://agent.example/agent.json";
const jwksUri = "https://agent.example/jwks.json";
const issuer = "https://company.example";
const assertionType = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const now = 1_800_000_000;

async function fixture(alg = "ES256") {
	const { publicKey, privateKey } = await generateKeyPair(alg, {
		extractable: true,
	});
	const jwk = { ...(await exportJWK(publicKey)), kid: "root", alg };
	const fetchFn = vi.fn(async (url: string) =>
		Response.json(
			url === clientId
				? { client_id: clientId, jwks_uri: jwksUri }
				: { keys: [jwk] },
		),
	);
	const claims = new Set<string>();
	const claimAssertion = vi.fn(async (claim: { jti: string }) => {
		if (claims.has(claim.jti)) return false;
		claims.add(claim.jti);
		return true;
	});
	const verifyAssertion = createPersonalAgentAssertionVerifier({
		fetchFn,
		now: () => now * 1000,
	});

	const verify = (
		input: Omit<
			Parameters<typeof verifyAssertion>[0],
			"issuer" | "claimAssertion"
		>,
	) => verifyAssertion({ ...input, issuer, claimAssertion });

	function sign(overrides: JWTPayload = {}, key = privateKey) {
		return new SignJWT({
			iss: clientId,
			sub: clientId,
			aud: issuer,
			iat: now,
			exp: now + 300,
			jti: "assertion-1",
			...overrides,
		})
			.setProtectedHeader({ alg, kid: "root", typ: "JWT" })
			.sign(key);
	}

	return { verify, sign, claimAssertion, fetchFn };
}

describe("Poppy OAuth client assertions", () => {
	it.each(["ES256", "PS384"])(
		"accepts a five-minute %s assertion from a URL client",
		async (alg) => {
			const f = await fixture(alg);
			await expect(
				f.verify({ assertion: await f.sign(), assertionType, clientId }),
			).resolves.toBe(clientId);
			expect(f.claimAssertion).toHaveBeenCalledWith({
				clientId,
				issuer,
				jti: "assertion-1",
				expiresAt: now + 300,
			});
		},
	);

	it("rejects malformed or misbound claims before looking up keys", async () => {
		const f = await fixture();
		for (const claims of [
			{ aud: [issuer] },
			{ aud: `${issuer}/oauth/token` },
			{ sub: undefined },
			{ sub: "https://other.example/agent.json" },
			{ exp: now },
			{ exp: now + 301 },
			{ iat: now + 10 },
			{ jti: undefined },
		]) {
			await expect(
				f.verify({ assertion: await f.sign(claims), assertionType }),
			).rejects.toMatchObject({ code: "invalid_client" });
		}
		expect(f.fetchFn).not.toHaveBeenCalled();
		expect(f.claimAssertion).not.toHaveBeenCalled();
	});

	it("claims replay protection only after verifying the signature", async () => {
		const f = await fixture();
		const unrelated = await generateKeyPair("ES256");
		await expect(
			f.verify({
				assertion: await f.sign({}, unrelated.privateKey),
				assertionType,
			}),
		).rejects.toMatchObject({ code: "invalid_client" });
		expect(f.claimAssertion).not.toHaveBeenCalled();
		const input = { assertion: await f.sign(), assertionType };
		const results = await Promise.allSettled([
			f.verify(input),
			f.verify(input),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toEqual([
			{ status: "fulfilled", value: clientId },
		]);
		expect(
			results.filter((result) => result.status === "rejected"),
		).toMatchObject([{ reason: { code: "invalid_client" } }]);
	});

	it("rejects a client that publishes keys at a different host", async () => {
		const f = await fixture();
		f.fetchFn.mockResolvedValueOnce(
			Response.json({
				client_id: clientId,
				jwks_uri: "https://other.example/jwks.json",
			}),
		);
		await expect(
			f.verify({ assertion: await f.sign(), assertionType }),
		).rejects.toMatchObject({ code: "invalid_client" });
		expect(f.fetchFn).toHaveBeenCalledTimes(1);
	});
});

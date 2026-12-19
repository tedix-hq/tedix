import * as jose from "jose";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { validateToken } from "./jwt";
import { TokenValidationError } from "./jwt-errors";

const KID = "K_example";

async function signingKey() {
	const { privateKey, publicKey } = await jose.generateKeyPair("RS256", {
		extractable: true,
	});
	const jwk = { ...(await jose.exportJWK(publicKey)), kid: KID, alg: "RS256" };
	return { privateKey, jwk };
}

function sessionToken(privateKey: CryptoKey, projectId: string) {
	return new jose.SignJWT({ drn: "DS", sub: "U_example" })
		.setProtectedHeader({ alg: "RS256", kid: KID })
		.setIssuer(projectId)
		.setIssuedAt()
		.setExpirationTime("10m")
		.sign(privateKey);
}

function serveKeys(jwk: jose.JWK) {
	return () => Promise.resolve(Response.json({ keys: [jwk] }));
}

async function codeOf(promise: Promise<unknown>) {
	const error = await promise.catch((caught: unknown) => caught);
	return (error as InstanceType<typeof TokenValidationError>).code;
}

describe("validateToken signing keys", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("verifies with the real SDK and reuses the fetched keys", async () => {
		const projectId = "P_cached_keys";
		const { privateKey, jwk } = await signingKey();
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(serveKeys(jwk));
		const token = await sessionToken(privateKey, projectId);

		await expect(validateToken(token, { projectId })).resolves.toMatchObject({
			sub: "U_example",
		});
		await expect(validateToken(token, { projectId })).resolves.toMatchObject({
			sub: "U_example",
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
			`/v3/keys/${projectId}`,
		);
	});

	it("rejects a token signed by a different key under a published key id", async () => {
		const projectId = "P_forged_signature";
		const published = await signingKey();
		const forger = await signingKey();
		vi.spyOn(globalThis, "fetch").mockImplementation(serveKeys(published.jwk));

		expect(
			await codeOf(
				validateToken(await sessionToken(forger.privateKey, projectId), {
					projectId,
				}),
			),
		).toBe("SIGNATURE_INVALID");
	});

	it("answers keys unavailable when a key fetch hangs, and a later request fetches again", async () => {
		const projectId = "P_hung_fetch";
		const { privateKey, jwk } = await signingKey();
		const token = await sessionToken(privateKey, projectId);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockImplementationOnce(() => new Promise<Response>(() => {}))
			.mockImplementation(serveKeys(jwk));

		const stalled = codeOf(validateToken(token, { projectId }));
		await vi.advanceTimersByTimeAsync(3_000);
		expect(await stalled).toBe("KEYS_UNAVAILABLE");

		await vi.advanceTimersByTimeAsync(5_000);
		await expect(validateToken(token, { projectId })).resolves.toMatchObject({
			sub: "U_example",
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});

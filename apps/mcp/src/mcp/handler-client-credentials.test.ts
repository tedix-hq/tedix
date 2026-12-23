import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveClientCredentialsToken } from "./credential-cache";

const TOKEN_URL = "https://auth.example.com/oauth2/token";
const CRED = "client-id:client-secret";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("resolveClientCredentialsToken", () => {
	it.each(["http://auth.example.com/token", "https://api.tedix.dev/token"])(
		"rejects %s in production before sending credentials",
		async (url) => {
			const fetchSpy = vi.fn();
			vi.stubGlobal("fetch", fetchSpy);
			const result = await resolveClientCredentialsToken(
				CRED,
				url,
				"client_credentials",
				crypto.randomUUID(),
				false,
			);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(result).toEqual({ token: null, error: expect.any(String) });
		},
	);

	it("never serves a short-lived bearer past the provider's expiry", async () => {
		vi.useFakeTimers();
		let minted = 0;
		vi.stubGlobal("fetch", async () =>
			Response.json({ access_token: `tok-${++minted}`, expires_in: 20 }),
		);
		const key = crypto.randomUUID();
		const resolve = () =>
			resolveClientCredentialsToken(
				CRED,
				TOKEN_URL,
				"client_credentials",
				key,
				false,
			);

		expect(await resolve()).toEqual({ token: "tok-1" });
		vi.advanceTimersByTime(5_000);
		expect(await resolve()).toEqual({ token: "tok-1" });
		vi.advanceTimersByTime(15_000);
		expect(await resolve()).toEqual({ token: "tok-2" });
	});
});

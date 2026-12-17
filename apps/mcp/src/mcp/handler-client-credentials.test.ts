import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveClientCredentialsToken } from "./credential-cache";

const TOKEN_URL = "https://auth.example.com/oauth2/token";
const CRED = "client-id:client-secret";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
	vi.useRealTimers();
});

function stubFetch(impl: (url: string, init?: RequestInit) => Response) {
	const fn = vi.fn(async (url: unknown, init?: unknown) =>
		impl(String(url), init as RequestInit | undefined),
	);
	globalThis.fetch = fn as unknown as typeof globalThis.fetch;
	return fn;
}

// The module-level credential cache has no test reset — every test uses its
// own cache key so entries can never leak across tests.
let keyCounter = 0;
function uniqueKey(): string {
	return `cc::test-tedi::conn::${TOKEN_URL}::${keyCounter++}`;
}

describe("resolveClientCredentialsToken", () => {
	it("rejects SSRF-unsafe token URLs in prod without calling fetch", async () => {
		const fetchSpy = stubFetch(() =>
			Response.json({ access_token: "should-not-mint" }),
		);

		expect(
			await resolveClientCredentialsToken(
				CRED,
				"http://auth.example.com/token",
				"client_credentials",
				uniqueKey(),
				false,
			),
		).toEqual({ token: null, error: "Invalid token URL: URL must use HTTPS" });
		expect(
			await resolveClientCredentialsToken(
				CRED,
				"https://api.tedix.dev/token",
				"client_credentials",
				uniqueKey(),
				false,
			),
		).toEqual({ token: null, error: "Invalid token URL: Blocked host" });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("never serves a short-lived bearer past the provider's expiry", async () => {
		vi.useFakeTimers();
		let minted = 0;
		const fetchSpy = stubFetch(() =>
			Response.json({ access_token: `tok-${++minted}`, expires_in: 20 }),
		);
		const key = uniqueKey();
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
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});
});

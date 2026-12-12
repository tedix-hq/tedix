import { expect, test } from "bun:test";
import { isolateRenewalTests } from "./renewal-test-env";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	readWorkspaceCredentials,
	writeWorkspaceCredentials,
} from "./credential-store";
import { refreshStoredSession } from "./stored-session-renewal";
import { WorkspaceOAuthProvider } from "./oauth-provider";

isolateRenewalTests();
const WORKSPACE = "acme";

const jwt = (claims: object) =>
	`${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

/**
 * An authorization server that rotates refresh tokens and, like Descope,
 * invalidates the whole family when a superseded token is presented. The reply
 * is held after the rotation commits: the window in which a killed client used
 * to lose the only valid token.
 */
function rotatingServer(beforeReply?: () => Promise<void>) {
	const state = { current: "refresh-0", rotations: 0, invalidated: false };
	let firstRequest: () => void;
	const requested = new Promise<void>((resolve) => {
		firstRequest = resolve;
	});
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/token")
				return new Response("not found", { status: 404 });
			const presented = new URLSearchParams(await request.text()).get(
				"refresh_token",
			);
			if (state.invalidated || presented !== state.current) {
				state.invalidated = true;
				return Response.json(
					{
						error: "invalid_grant",
						error_description: "E064006 JWT family ID invalidated",
					},
					{ status: 400 },
				);
			}
			state.rotations += 1;
			state.current = `refresh-${state.rotations}`;
			firstRequest();
			await beforeReply?.();
			return Response.json({
				access_token: jwt({
					sub: "user-1",
					exp: Math.floor(Date.now() / 1000) + 600,
				}),
				token_type: "Bearer",
				expires_in: 600,
				refresh_token: state.current,
			});
		},
	});
	return { server, state, requested };
}

function storeExpiredLogin(base: string, refreshToken: string) {
	writeWorkspaceCredentials(WORKSPACE, {
		loginId: "user-1",
		mcpUrl: `${base}/mcp`,
		accessTokenExpiresAtSeconds: Math.floor(Date.now() / 1000) - 1,
		oauthTokens: {
			access_token: jwt({ sub: "user-1", exp: 1 }),
			token_type: "Bearer",
			refresh_token: refreshToken,
		},
		oauthClientInformation: { client_id: "client-1" },
		oauthDiscoveryState: {
			authorizationServerUrl: base,
			authorizationServerMetadata: {
				issuer: base,
				authorization_endpoint: `${base}/authorize`,
				token_endpoint: `${base}/token`,
				response_types_supported: ["code"],
			},
		},
	});
}

test("renewal journal redacts before truncating unexpected replies to 120 bytes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-renewal-redaction-"));
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = dir;
	try {
		const base = "https://auth.fixture.example";
		storeExpiredLogin(base, "refresh-0");
		const stored = readWorkspaceCredentials(WORKSPACE)!;
		const provider = new WorkspaceOAuthProvider({
			workspace: WORKSPACE,
			mcpUrl: `${base}/mcp`,
		});
		const body = `refresh-0 ${stored.oauthTokens!.access_token} Bearer secret-value ${"é".repeat(150)}`;
		expect(
			await refreshStoredSession(provider, {
				isDarkWake: () => false,
				fetchFn: async () => new Response(body, { status: 502 }),
			}),
		).toBe("uncertain");
		const journal = readFileSync(join(dir, "renewals.log"), "utf8");
		expect(journal).not.toContain("refresh-0");
		expect(journal).not.toContain(stored.oauthTokens!.access_token);
		expect(journal).not.toContain("secret-value");
		expect(
			Buffer.byteLength(JSON.parse(journal).responsePreview),
		).toBeLessThanOrEqual(120);
	} finally {
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a new login saved during a transient response is never overwritten", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-renewal-replacement-"));
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = dir;
	try {
		const base = "https://auth.fixture.example";
		storeExpiredLogin(base, "refresh-0");
		const provider = new WorkspaceOAuthProvider({
			workspace: WORKSPACE,
			mcpUrl: `${base}/mcp`,
		});
		expect(
			await refreshStoredSession(provider, {
				isDarkWake: () => false,
				fetchFn: async () => {
					storeExpiredLogin(base, "new-human-grant");
					return new Response("unavailable", { status: 503 });
				},
			}),
		).toBe("uncertain");
		expect(
			readWorkspaceCredentials(WORKSPACE)?.oauthTokens?.refresh_token,
		).toBe("new-human-grant");
		expect(
			readWorkspaceCredentials(WORKSPACE)?.oauthRefreshPending,
		).toBeUndefined();
	} finally {
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a rotated but unanswered exchange never replays its spent token", async () => {
	const { server, state, requested } = rotatingServer(() => Bun.sleep(200));
	const base = `http://127.0.0.1:${server.port}`;
	try {
		storeExpiredLogin(base, state.current);
		const provider = new WorkspaceOAuthProvider({
			workspace: WORKSPACE,
			mcpUrl: `${base}/mcp`,
		});
		expect(
			await refreshStoredSession(provider, {
				timeoutMs: 50,
				isDarkWake: () => false,
				fetchFn: async (input, init) => {
					const response = fetch(input, { ...init, signal: undefined });
					void response.catch(() => {});
					await requested;
					const signal = init?.signal;
					if (!signal) throw new Error("Expected a bounded refresh request");
					if (signal.aborted) signal.throwIfAborted();
					await new Promise<void>((_resolve, reject) =>
						signal.addEventListener("abort", () => reject(signal.reason), {
							once: true,
						}),
					);
					return response;
				},
			}),
		).toBe("uncertain");
		for (let n = 0; n < 4; n++)
			expect(await refreshStoredSession(provider)).toBe("uncertain");
		expect(state.rotations).toBe(1);
		expect(state.invalidated).toBe(false);
		expect(readWorkspaceCredentials(WORKSPACE)?.oauthRefreshPending).toBe(true);
	} finally {
		server.stop(true);
	}
});

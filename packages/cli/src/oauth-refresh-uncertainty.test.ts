import { expect, test } from "bun:test";
import { isolateRenewalTests } from "./renewal-test-env";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshStoredSession, WorkspaceOAuthProvider } from "./oauth-provider";
import {
	readWorkspaceCredentials,
	writeWorkspaceCredentials,
	type WorkspaceCredential,
} from "./credential-store";

isolateRenewalTests();

const providerModule = new URL("./oauth-provider.ts", import.meta.url).pathname;
const storeModule = new URL("./credential-store.ts", import.meta.url).pathname;

test("a stale metadata save cannot restore a superseded refresh token", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-stale-provider-"));
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = dir;
	try {
		const credential: WorkspaceCredential = {
			loginId: "fixture-user",
			oauthTokens: {
				access_token: "old-access",
				refresh_token: "old-refresh",
				token_type: "Bearer",
			},
		};
		writeWorkspaceCredentials("fixture", credential);
		const provider = new WorkspaceOAuthProvider({
			mcpUrl: "https://fixture.example/mcp",
			workspace: "fixture",
			credential,
			persist: true,
		});
		const fresh = {
			...credential,
			oauthTokens: {
				...credential.oauthTokens!,
				access_token: "new-access",
				refresh_token: "new-refresh",
			},
		};
		writeWorkspaceCredentials("fixture", fresh);
		await expect(
			provider.saveClientInformation({ client_id: "fixture-client" }),
		).rejects.toThrow("Credentials changed");
		expect(readWorkspaceCredentials("fixture")?.oauthTokens).toEqual(
			fresh.oauthTokens,
		);
	} finally {
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const failure of ["timeout", "body-timeout", "killed", "save"] as const) {
	test(`a ${failure} after rotation cannot replay the consumed token`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-uncertain-refresh-"));
		let requests = 0;
		let invalidated = false;
		let markedBeforeSend = false;
		let requested!: () => void;
		const requestReceived = new Promise<void>((resolve) => {
			requested = resolve;
		});
		// A timed-out exchange never gets an answer, so the client's deadline is
		// what ends it, however long the request took to arrive.
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		// Pin IPv4: the spawned child resolves the token endpoint itself, and a
		// localhost that prefers ::1 would fail before connect — which the
		// refresh path reads as "unsent" and correctly lifts the fence.
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch() {
				requests++;
				markedBeforeSend =
					readWorkspaceCredentials("fixture", { configDir: dir })
						?.oauthRefreshPending === true;
				if (requests > 1) {
					invalidated = true;
					return Response.json(
						{
							error: "invalid_grant",
							error_description: "E064006 family ID invalidated",
						},
						{ status: 400 },
					);
				}
				requested();
				if (failure === "timeout" || failure === "killed") await released;
				if (failure === "body-timeout")
					return new Response(
						new ReadableStream({
							async start(controller) {
								controller.enqueue(
									new TextEncoder().encode('{"access_token":'),
								);
								await released;
								controller.close();
							},
						}),
						{ headers: { "content-type": "application/json" } },
					);
				return Response.json({
					access_token: "new-access",
					refresh_token: "new-refresh",
					token_type: "Bearer",
					expires_in: 600,
				});
			},
		});
		const credential: WorkspaceCredential = {
			loginId: "fixture-user",
			mcpUrl: "https://fixture.example/mcp",
			accessTokenExpiresAtSeconds: 1,
			oauthTokens: {
				access_token: "expired",
				refresh_token: "original-refresh",
				token_type: "Bearer",
			},
			oauthClientInformation: { client_id: "fixture-client" },
			oauthDiscoveryState: {
				authorizationServerUrl: server.url.origin,
				authorizationServerMetadata: {
					issuer: server.url.origin,
					authorization_endpoint: `${server.url.origin}/authorize`,
					token_endpoint: `${server.url.origin}/token`,
					response_types_supported: ["code"],
				},
			},
		};
		writeWorkspaceCredentials("fixture", credential, { configDir: dir });
		const command = (first = false) =>
			Bun.spawn(
				[
					process.execPath,
					"-e",
					`
			import { WorkspaceOAuthProvider, refreshStoredSession } from ${JSON.stringify(providerModule)};
			import { readWorkspaceCredentials } from ${JSON.stringify(storeModule)};
			const credential = readWorkspaceCredentials("fixture");
			const provider = new WorkspaceOAuthProvider({ mcpUrl: credential.mcpUrl, workspace: "fixture", credential });
			${first && failure === "save" ? 'provider.saveRenewedTokens = async () => { throw new Error("disk unavailable"); };' : ""}
			const result = await refreshStoredSession(provider, { isDarkWake: () => false, timeoutMs: ${first && failure === "timeout" ? 500 : first && failure === "body-timeout" ? 800 : 2000} });
			console.log(result);
		`,
				],
				{
					env: { ...process.env, TEDIX_CONFIG_DIR: dir },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
		const first = command(true);
		const children = [first];
		try {
			// Fail fast, not by hanging, if the first refresh gave up unsent.
			const exitedUnsent = await Promise.race([
				requestReceived.then(() => false),
				first.exited.then(() => true),
			]);
			expect(exitedUnsent).toBe(false);
			if (failure === "killed") first.kill("SIGKILL");
			await first.exited;
			const retry = command();
			children.push(retry);
			expect(await retry.exited).toBe(0);
			expect((await new Response(retry.stdout).text()).trim()).toBe(
				"uncertain",
			);
			expect(markedBeforeSend).toBe(true);
			expect(requests).toBe(1);
			expect(invalidated).toBe(false);
			expect(
				readWorkspaceCredentials("fixture", { configDir: dir })
					?.oauthRefreshPending,
			).toBe(true);

			// A metadata write from a stale provider must not erase the fence.
			writeWorkspaceCredentials("fixture", credential, { configDir: dir });
			expect(
				readWorkspaceCredentials("fixture", { configDir: dir })
					?.oauthRefreshPending,
			).toBe(true);
			// A new human grant has a different token and replaces the uncertain one.
			writeWorkspaceCredentials(
				"fixture",
				{
					...credential,
					oauthTokens: {
						...credential.oauthTokens!,
						refresh_token: "fresh-login",
					},
				},
				{ configDir: dir },
			);
			expect(
				readWorkspaceCredentials("fixture", { configDir: dir })
					?.oauthRefreshPending,
			).toBeUndefined();
		} finally {
			release();
			for (const child of children) {
				child.kill();
				await child.exited;
			}
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15_000);
}

test("a DNS connection failure leaves the refresh token reusable", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tedix-unsent-refresh-"));
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = dir;
	try {
		const origin = "https://auth.fixture.example";
		const credential: WorkspaceCredential = {
			loginId: "fixture-user",
			mcpUrl: "https://fixture.example/mcp",
			accessTokenExpiresAtSeconds: 1,
			oauthTokens: {
				access_token: "expired",
				refresh_token: "original-refresh",
				token_type: "Bearer",
			},
			oauthClientInformation: { client_id: "fixture-client" },
			oauthDiscoveryState: {
				authorizationServerUrl: origin,
				authorizationServerMetadata: {
					issuer: origin,
					authorization_endpoint: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					response_types_supported: ["code"],
				},
			},
		};
		writeWorkspaceCredentials("fixture", credential);
		const provider = new WorkspaceOAuthProvider({
			mcpUrl: "https://fixture.example/mcp",
			workspace: "fixture",
			credential,
		});
		let attempts = 0;
		// Waking from sleep: DNS or the socket fails before a byte is sent.
		const fetchFn = async (): Promise<Response> => {
			attempts++;
			throw Object.assign(new TypeError("ENOTFOUND: Unable to connect"), {
				code: "ENOTFOUND",
			});
		};
		for (let round = 0; round < 2; round++) {
			expect(
				await refreshStoredSession(provider, {
					fetchFn,
					isDarkWake: () => false,
				}),
			).toBe("deferred-offline");
			expect(
				readWorkspaceCredentials("fixture")?.oauthRefreshPending,
			).toBeUndefined();
			expect(attempts).toBe((round + 1) * 2);
			expect(
				readWorkspaceCredentials("fixture")?.oauthTokens?.refresh_token,
			).toBe("original-refresh");
		}
		expect(attempts).toBe(4);
	} finally {
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

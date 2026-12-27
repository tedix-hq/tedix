import { expect, test } from "bun:test";
import { isolateRenewalTests } from "./renewal-test-env";
import { WorkspaceOAuthProvider } from "./oauth-provider";
import { renewStoredSession } from "./stored-session-renewal";
import {
	readWorkspaceCredentials,
	writeWorkspaceCredentials,
	type WorkspaceCredential,
} from "./credential-store";

isolateRenewalTests();

const providerModule = new URL("./oauth-provider.ts", import.meta.url).pathname;
const refreshModule = new URL("./stored-session-refresh.ts", import.meta.url)
	.pathname;
const storeModule = new URL("./credential-store.ts", import.meta.url).pathname;

test("eight processes share one rotated refresh", async () => {
	let requests = 0;
	let ready = 0;
	let release!: () => void;
	const barrier = new Promise<void>((resolve) => {
		release = resolve;
	});
	// Pin IPv4: spawned children resolve localhost themselves, and a ::1
	// preference would fail before connect.
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			if (new URL(request.url).pathname === "/ready") {
				if (++ready === 8) release();
				await barrier;
				return new Response("ready");
			}
			requests++;
			const body = await request.formData();
			expect(body.get("refresh_token")).toBe("original-refresh");
			await Bun.sleep(50);
			return Response.json({
				access_token: "cached-access",
				refresh_token: "rotated-refresh",
				token_type: "Bearer",
				expires_in: 600,
			});
		},
	});
	const credential: WorkspaceCredential = {
		loginId: "fixture-user",
		org: "org_fixture",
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
	writeWorkspaceCredentials("fixture", credential);
	const children = Array.from({ length: 8 }, (_, lane) =>
		Bun.spawn(
			[
				process.execPath,
				"-e",
				`
				import { WorkspaceOAuthProvider } from ${JSON.stringify(providerModule)};
				import { refreshStoredSession } from ${JSON.stringify(refreshModule)};
				import { readWorkspaceCredentials } from ${JSON.stringify(storeModule)};
				const credential = readWorkspaceCredentials("fixture");
				const provider = new WorkspaceOAuthProvider({
					mcpUrl: credential.mcpUrl, credential,
					${lane % 2 ? 'workspace: "fixture",' : ""}
				});
				await fetch(${JSON.stringify(`${server.url.origin}/ready`)});
				const outcome = await refreshStoredSession(provider, {
					${lane % 2 ? "" : 'workspace: "fixture",'}
					sleepCheck: () => ({ wait: false, decidedBy: "test" }),
				});
				console.log(JSON.stringify({ outcome, token: provider.tokens()?.access_token }));
			`,
			],
			{
				env: { ...process.env },
				stdout: "pipe",
				stderr: "pipe",
			},
		),
	);
	try {
		const results = await Promise.all(
			children.map(async (child) => ({
				code: await child.exited,
				stdout: await new Response(child.stdout).text(),
				stderr: await new Response(child.stderr).text(),
			})),
		);
		for (const result of results) expect(result.code, result.stderr).toBe(0);
		expect(requests).toBe(1);
		const outcomes = results.map((result) => JSON.parse(result.stdout));
		expect(
			outcomes.filter((result) => result.outcome === "refreshed"),
		).toHaveLength(1);
		expect(
			outcomes.filter((result) => result.outcome === "not-needed"),
		).toHaveLength(7);
		for (const result of outcomes) expect(result.token).toBe("cached-access");
		const saved = readWorkspaceCredentials("fixture");
		expect(saved?.oauthTokens?.refresh_token).toBe("rotated-refresh");
		expect(saved?.oauthRefreshPending).toBeUndefined();
		expect(saved?.org).toBe("org_fixture");

		const provider = new WorkspaceOAuthProvider({
			workspace: "fixture",
			mcpUrl: credential.mcpUrl!,
			credential,
		});
		expect(
			await renewStoredSession(provider, {
				command: ["/nonexistent-renewer", []],
			}),
		).toBe("not-needed");
	} finally {
		for (const child of children) child.kill();
		await Promise.all(children.map((child) => child.exited));
		server.stop(true);
	}
}, 20_000);

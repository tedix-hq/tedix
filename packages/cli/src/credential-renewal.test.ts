import { describe, expect, spyOn, test } from "bun:test";
import { isolateRenewalTests } from "./renewal-test-env";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	readWorkspaceCredentials,
	writeWorkspaceCredentials,
} from "./credential-store";
import { kernelProcessTable } from "./process-facts";
import {
	RENEWAL_HANDOFF_ENV,
	renewStoredSession,
	refreshStoredSession,
	WorkspaceOAuthProvider,
} from "./oauth-provider";

isolateRenewalTests();

const CLI = fileURLToPath(new URL("./index.ts", import.meta.url));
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

/** An ordinary stored-login command; it renews before calling the gateway. */
function startCommand() {
	const child = spawn(
		process.execPath,
		[CLI, "--workspace", WORKSPACE, "work", "list"],
		{ detached: true, stdio: "ignore" },
	);
	const exited = new Promise<void>((resolve) => child.once("close", resolve));
	return { child, exited };
}

/** Claude Code's timed-out hook kill: every descendant by parent PID. */
function killDescendants(root: number) {
	const children = new Map<number, number[]>();
	let rows = kernelProcessTable();
	if (!rows) {
		const ps = Bun.spawnSync(["ps", "-A", "-o", "pid=", "-o", "ppid="]);
		rows = ps.stdout
			.toString()
			.split("\n")
			.flatMap((line) => {
				const [pid, ppid] = line.trim().split(/\s+/).map(Number);
				return pid && ppid ? [{ pid, ppid, comm: "", args: "" }] : [];
			});
	}
	for (const { pid, ppid } of rows) {
		if (pid && ppid) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
	}
	const queue = [root];
	for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
		queue.push(...(children.get(pid) ?? []));
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
}

async function until(check: () => boolean, timeoutMs: number) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() > deadline) return false;
		await Bun.sleep(50);
	}
	return true;
}

describe("stored login renewal across processes", () => {
	test("six commands killed mid-renewal still leave the login usable", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-renewal-"));
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = configDir;
		const reply = Promise.withResolvers<void>();
		const { server, state, requested } = rotatingServer(() => reply.promise);
		const base = `http://127.0.0.1:${server.port}`;
		const storedRefresh = () =>
			readWorkspaceCredentials(WORKSPACE)?.oauthTokens?.refresh_token;
		try {
			storeExpiredLogin(base, state.current);

			// Six commands need a renewal at once. Kill every one of them, the way a
			// hook deadline kills its process group, after the server rotated the
			// token but before its reply arrives.
			const first = Array.from({ length: 6 }, startCommand);
			await requested;
			for (const { child } of first) {
				try {
					process.kill(-child.pid!, "SIGKILL");
				} catch {}
			}
			await Promise.all(first.map(({ exited }) => exited));
			reply.resolve();
			expect(await until(() => storedRefresh() === state.current, 15_000)).toBe(
				true,
			);
			expect(state.rotations).toBe(1);

			// The next renewal presents the token the server issued, not the one
			// it superseded, so the family survives.
			storeExpiredLogin(base, state.current);
			await startCommand().exited;
			expect(state.invalidated).toBe(false);
			expect(state.rotations).toBe(2);
			expect(storedRefresh()).toBe(state.current);
		} finally {
			reply.resolve();
			server.stop(true);
			if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = previous;
		}
	}, 60_000);

	test("a command whose whole process tree is killed still saves the rotation", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-renewal-"));
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = configDir;
		const reply = Promise.withResolvers<void>();
		const { server, state, requested } = rotatingServer(() => reply.promise);
		const base = `http://127.0.0.1:${server.port}`;
		try {
			storeExpiredLogin(base, state.current);
			// Claude Code kills a timed-out hook's descendants by parent PID, which
			// reaches a renewer in its own process group too.
			const command = startCommand();
			await requested;
			killDescendants(command.child.pid!);
			await command.exited;
			reply.resolve();
			expect(
				await until(
					() =>
						readWorkspaceCredentials(WORKSPACE)?.oauthTokens?.refresh_token ===
						state.current,
					15_000,
				),
			).toBe(true);
			expect(state.rotations).toBe(1);
		} finally {
			reply.resolve();
			server.stop(true);
			if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = previous;
		}
	}, 30_000);

	test("the renewer is started without a shell, so metacharacters stay inert", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-renewal-$(touch x);`x`'\""));
		const canary = join(dir, "injected");
		const record = join(dir, "record.json");
		const renewer = join(dir, "renewer;$(touch x).ts");
		writeFileSync(
			renewer,
			`require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({ ppid: process.ppid, argv: process.argv.slice(2), handoff: process.env.${RENEWAL_HANDOFF_ENV} ?? null }));
process.stdout.write("unavailable\\n");`,
		);
		const workspace = `acme; touch ${canary} $(touch ${canary}) \`touch ${canary}\``;
		writeWorkspaceCredentials(
			workspace,
			{
				loginId: "fixture-user",
				mcpUrl: "https://fixture.example/mcp",
				accessTokenExpiresAtSeconds: 1,
				oauthTokens: {
					access_token: "expired",
					refresh_token: "refresh",
					token_type: "Bearer",
				},
			},
			{ configDir: dir },
		);
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = dir;
		try {
			const provider = new WorkspaceOAuthProvider({
				workspace,
				mcpUrl: "https://fixture.example/mcp",
			});
			const outcome = await renewStoredSession(provider, {
				workspace,
				command: [process.execPath, [renewer]],
			});
			expect(outcome).toBe("unavailable");
			const seen = JSON.parse(readFileSync(record, "utf8"));
			expect(seen.argv).toEqual(["auth", "renew", "--workspace", workspace]);
			// Started directly: a shell in between would be the renewer's parent.
			expect(seen.ppid).toBe(process.pid);
			expect(seen.handoff).toBe(process.platform === "win32" ? null : "1");
			expect(existsSync(canary)).toBe(false);
		} finally {
			if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

for (const [status, body, oauthError, terminal] of [
	[500, '{"error":"invalid_grant"}', "invalid_grant", false],
	[
		429,
		'{"error":"temporarily_unavailable"}',
		"temporarily_unavailable",
		false,
	],
	[400, "<html>bad gateway</html>", undefined, false],
	[200, "{", undefined, false],
	[400, '{"error":"invalid_grant"}', "invalid_grant", true],
	[403, '{"error":"access_denied"}', "access_denied", true],
] as const) {
	test(`renewal classifies HTTP ${status}: ${body}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-renewal-response-"));
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = dir;
		try {
			const base = "https://auth.fixture.example";
			storeExpiredLogin(base, "refresh-0");
			const provider = new WorkspaceOAuthProvider({
				workspace: WORKSPACE,
				mcpUrl: `${base}/mcp`,
			});
			let posts = 0;
			const fetchFn = async (_input: unknown, init?: RequestInit) => {
				posts++;
				expect((init?.body as URLSearchParams).get("refresh_token")).toBe(
					"refresh-0",
				);
				if (posts === 1) return new Response(body, { status });
				return Response.json({
					access_token: jwt({
						sub: "user-1",
						exp: Math.floor(Date.now() / 1000) + 600,
					}),
					token_type: "Bearer",
					refresh_token: "refresh-1",
					expires_in: 600,
				});
			};
			expect(
				await refreshStoredSession(provider, {
					fetchFn,
					isDarkWake: () => false,
				}),
			).toBe(terminal ? "invalidated" : "uncertain");
			const stored = readWorkspaceCredentials(WORKSPACE)!;
			expect(stored.oauthRefreshPending).toBe(terminal ? undefined : true);
			expect(stored.oauthRefreshInvalidated).toBe(terminal ? true : undefined);
			const entry = JSON.parse(
				readFileSync(join(dir, "renewals.log"), "utf8").trim(),
			);
			expect(entry.httpStatus).toBe(status);
			expect(entry.oauthError).toBe(oauthError);
			expect(entry.failure).toBe(
				terminal ? "oauth-error" : "unconfirmed-response",
			);
			if (!oauthError) expect(entry.responsePreview).toBe(body);
			expect(
				await refreshStoredSession(provider, {
					fetchFn,
					isDarkWake: () => false,
				}),
			).toBe(terminal ? "invalidated" : "uncertain");
			expect(posts).toBe(1);
			expect(
				readWorkspaceCredentials(WORKSPACE)?.oauthTokens?.refresh_token,
			).toBe("refresh-0");
		} finally {
			if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = previous;
			rmSync(dir, { recursive: true, force: true });
		}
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

test("a proven pre-connect failure retries once and saves the only rotation", async () => {
	const { server, state } = rotatingServer();
	const base = `http://127.0.0.1:${server.port}`;
	const timer = spyOn(globalThis, "setTimeout");
	try {
		storeExpiredLogin(base, state.current);
		const provider = new WorkspaceOAuthProvider({
			workspace: WORKSPACE,
			mcpUrl: `${base}/mcp`,
		});
		let calls = 0;
		expect(
			await refreshStoredSession(provider, {
				isDarkWake: () => false,
				fetchFn: async (input, init) => {
					if (++calls === 1)
						throw Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
					return fetch(input, init);
				},
			}),
		).toBe("refreshed");
		expect(
			timer.mock.calls.some(([, ms]) => typeof ms === "number" && ms > 15_000),
		).toBe(true);
		expect(calls).toBe(2);
		expect(state.rotations).toBe(1);
		expect(state.invalidated).toBe(false);
	} finally {
		timer.mockRestore();
		server.stop(true);
	}
});

test.each(["dark-wake", "offline", "dark-wake-before-retry"] as const)(
	"renewal defers %s without fencing the token and can renew later",
	async (condition) => {
		const { server, state } = rotatingServer();
		const base = `http://127.0.0.1:${server.port}`;
		try {
			storeExpiredLogin(base, state.current);
			const provider = new WorkspaceOAuthProvider({
				workspace: WORKSPACE,
				mcpUrl: `${base}/mcp`,
			});
			let calls = 0;
			const outcome = await refreshStoredSession(provider, {
				isDarkWake: () =>
					condition === "dark-wake" ||
					(condition === "dark-wake-before-retry" && calls > 0),
				hasNetwork: () => condition !== "offline",
				fetchFn: async () => {
					calls++;
					throw Object.assign(new Error("offline"), { code: "ENETUNREACH" });
				},
			});
			expect(outcome).toBe(
				condition === "offline" ? "deferred-offline" : "deferred-dark-wake",
			);
			expect(calls).toBe(condition === "dark-wake-before-retry" ? 1 : 0);
			expect(
				JSON.parse(
					readFileSync(
						join(process.env.TEDIX_CONFIG_DIR!, "renewals.log"),
						"utf8",
					),
				),
			).toMatchObject({
				result: outcome,
				phase: "not-sent",
				darkWake: condition !== "offline",
			});
			const stored = readWorkspaceCredentials(WORKSPACE);
			expect(stored?.oauthRefreshPending).toBeUndefined();
			expect(stored?.oauthTokens?.refresh_token).toBe("refresh-0");
			expect(
				await refreshStoredSession(provider, { isDarkWake: () => false }),
			).toBe("refreshed");
			expect(state.rotations).toBe(1);
			expect(state.invalidated).toBe(false);
		} finally {
			server.stop(true);
		}
	},
);

test.each([false, true])(
	"pre-connect exhaustion stays unfenced (deadline elapsed: %s)",
	async (elapsed) => {
		const { server, state } = rotatingServer();
		const base = `http://127.0.0.1:${server.port}`;
		try {
			storeExpiredLogin(base, state.current);
			const provider = new WorkspaceOAuthProvider({
				workspace: WORKSPACE,
				mcpUrl: `${base}/mcp`,
			});
			let calls = 0;
			expect(
				await refreshStoredSession(provider, {
					timeoutMs: elapsed ? 10 : 1000,
					isDarkWake: () => false,
					fetchFn: async () => {
						calls++;
						if (elapsed) await Bun.sleep(30);
						throw Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
					},
				}),
			).toBe("deferred-offline");
			expect(calls).toBe(elapsed ? 1 : 2);
			expect(state.rotations).toBe(0);
			expect(
				JSON.parse(
					readFileSync(
						join(process.env.TEDIX_CONFIG_DIR!, "renewals.log"),
						"utf8",
					),
				),
			).toMatchObject({ result: "deferred-offline", phase: "not-sent" });
			expect(
				readWorkspaceCredentials(WORKSPACE)?.oauthRefreshPending,
			).toBeUndefined();
		} finally {
			server.stop(true);
		}
	},
);

test.each(["exchange-error", "http-error", "malformed"] as const)(
	"failed pre-connect attempts followed by a rotated %s never replay the token",
	async (failure) => {
		const { server, state } = rotatingServer();
		const base = `http://127.0.0.1:${server.port}`;
		try {
			storeExpiredLogin(base, state.current);
			const provider = new WorkspaceOAuthProvider({
				workspace: WORKSPACE,
				mcpUrl: `${base}/mcp`,
			});
			let attempts = 0;
			expect(
				await refreshStoredSession(provider, {
					isDarkWake: () => false,
					fetchFn: async () => {
						attempts++;
						throw Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
					},
				}),
			).toBe("deferred-offline");
			expect(attempts).toBe(2);
			expect(
				readWorkspaceCredentials(WORKSPACE)?.oauthRefreshPending,
			).toBeUndefined();
			expect(state.rotations).toBe(0);

			expect(
				await refreshStoredSession(provider, {
					isDarkWake: () => false,
					fetchFn: async (input, init) => {
						const response = await fetch(input, init);
						await response.text();
						if (failure === "exchange-error")
							throw Object.assign(new Error("socket closed after rotation"), {
								code: "ECONNRESET",
							});
						return new Response(
							failure === "http-error" ? "upstream unavailable" : "{",
							{
								status: failure === "http-error" ? 503 : 200,
							},
						);
					},
				}),
			).toBe("uncertain");
			for (let n = 0; n < 4; n++)
				expect(await refreshStoredSession(provider)).toBe("uncertain");
			expect(state.rotations).toBe(1);
			expect(state.invalidated).toBe(false);
			expect(readWorkspaceCredentials(WORKSPACE)?.oauthRefreshPending).toBe(
				true,
			);
			expect(
				readWorkspaceCredentials(WORKSPACE)?.oauthTokens?.refresh_token,
			).toBe("refresh-0");
		} finally {
			server.stop(true);
		}
	},
);

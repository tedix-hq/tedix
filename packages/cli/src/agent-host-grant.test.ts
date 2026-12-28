import { describe, expect, it, mock, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import * as childProcess from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keychainStore } from "./agent-host-credential-stores";
import { revokeAgentHostGrants } from "./agent-host-grant";
import { readAgentHostProfile } from "./agent-host-profile";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";

const token = (revision?: string) =>
	`e30.${Buffer.from(JSON.stringify({ aud: TEDIX_CONNECT_MCP_URL, token_type: "access_token", dci: "shared-consent", tedixConsentRevision: revision })).toString("base64url")}.signature`;

describe("checking an agent's Tedix account", () => {
	it("refuses ambiguous or changed credentials rather than reporting the wrong account", async () => {
		const credential = (name: string) => ({
			accessToken: token(name),
			refreshToken: "private-refresh",
		});
		let stored = credential("before");
		const store = { read: () => stored, write: () => {} };
		const fetchAmbiguous = mock(
			async () => new Response(null, { status: 500 }),
		);
		await expect(
			readAgentHostProfile("devin", {
				stores: [store, { read: () => credential("other"), write: () => {} }],
				fetcher: fetchAmbiguous,
			}),
		).rejects.toThrow();
		expect(fetchAmbiguous).not.toHaveBeenCalled();
		await expect(
			readAgentHostProfile("opencode", {
				stores: [store],
				fetcher: async (_url, init) => {
					const request = JSON.parse(String(init?.body));
					if (request.method === "tools/call") stored = credential("after");
					return Response.json({
						jsonrpc: "2.0",
						id: request.id,
						result:
							request.method === "server/discover"
								? { supportedVersions: ["2026-07-28"] }
								: {
										structuredContent: { id: "old", email: "old@example.com" },
									},
					});
				},
			}),
		).rejects.toThrow(/sign-in.*changed/i);
	});
});

describe("removing one agent's stored Tedix sign-in", () => {
	it("keeps local credentials when the server fails or a concurrent renewal changes the token", async () => {
		for (const renew of [false, true]) {
			let stored = { access_token: token("install"), refresh_token: "before" };
			let writes = 0;
			await expect(
				revokeAgentHostGrants("devin", {
					stores: [
						{
							read: () => stored,
							write: () => {
								writes++;
							},
						},
					],
					fetcher: async () => {
						if (renew) stored = { ...stored, refresh_token: "renewed" };
						return renew
							? Response.json({ revoked: true })
							: new Response(null, { status: 503 });
					},
				}),
			).rejects.toThrow();
			expect(writes).toBe(0);
		}
	});
});

describe("finding OpenCode's Tedix sign-in", () => {
	it("checks the version 1 file unless version 2 is signed in, and removes both", async () => {
		const root = mkdtempSync(join(tmpdir(), "tedix-opencode-"));
		const env = { XDG_DATA_HOME: root };
		const directory = join(root, "opencode");
		const file = join(directory, "mcp-auth.json");
		const other = { tokens: { accessToken: "other" } };
		const tokens = (name: string) => ({
			accessToken: token(name),
			refreshToken: `refresh-${name}`,
		});
		const checkedWith = async () => {
			const bearers = new Set<string | null>();
			await readAgentHostProfile("opencode", {
				env,
				fetcher: async (_url, init) => {
					bearers.add(new Headers(init?.headers).get("authorization"));
					const request = JSON.parse(String(init?.body));
					return Response.json({
						jsonrpc: "2.0",
						id: request.id,
						result:
							request.method === "server/discover"
								? { supportedVersions: ["2026-07-28"] }
								: { structuredContent: { id: "user" } },
					});
				},
			});
			return [...bearers];
		};
		mkdirSync(directory);
		const db = new Database(join(directory, "opencode.db"));
		try {
			db.run(
				"CREATE TABLE credential (id TEXT, integration_id TEXT, value TEXT, active INTEGER)",
			);
			await expect(checkedWith()).rejects.toThrow(/Update OpenCode/);

			writeFileSync(
				file,
				JSON.stringify({
					other,
					tedix: { tokens: tokens("one"), serverUrl: TEDIX_CONNECT_MCP_URL },
				}),
			);
			expect(await checkedWith()).toEqual([`Bearer ${token("one")}`]);

			db.run("INSERT INTO credential VALUES ('row', ?, ?, 1)", [
				`mcp_${createHash("sha1").update(`tedix\0${TEDIX_CONNECT_MCP_URL}`).digest("hex").slice(0, 16)}`,
				JSON.stringify({
					type: "oauth",
					access: token(),
					refresh: "refresh-two",
				}),
			]);
			expect(await checkedWith()).toEqual([`Bearer ${token()}`]);
			const revoke = mock(async () => Response.json({ revoked: true }));
			await expect(
				revokeAgentHostGrants("opencode", { env, fetcher: revoke }),
			).rejects.toThrow(/Disconnect Tedix in the agent/);
			expect(revoke).not.toHaveBeenCalled();
			expect(await checkedWith()).toEqual([`Bearer ${token()}`]);
			db.run("UPDATE credential SET value = ? WHERE id = 'row'", [
				JSON.stringify({
					type: "oauth",
					access: token("two"),
					refresh: "refresh-two",
				}),
			]);
			expect(await checkedWith()).toEqual([`Bearer ${token("two")}`]);

			const ended: string[] = [];
			await revokeAgentHostGrants("opencode", {
				env,
				fetcher: async (_url, init) => {
					ended.push(JSON.parse(String(init?.body)).refreshToken);
					return Response.json({ revoked: true });
				},
			});
			expect(ended.sort()).toEqual(["refresh-one", "refresh-two"]);
			expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ other });
			expect(db.query("SELECT id FROM credential").all()).toEqual([]);
		} finally {
			db.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("updating an agent's Keychain sign-in", () => {
	it("sends the credential on stdin and bounds every security call", () => {
		const secret = 'private-refresh-"quoted"';
		const calls: {
			args: readonly string[];
			options: { input?: unknown; timeout?: number };
		}[] = [];
		const spawn = spyOn(childProcess, "spawnSync").mockImplementation(((
			_command: string,
			args: readonly string[],
			options: { input?: unknown; timeout?: number },
		) => {
			calls.push({ args, options });
			const stdout = args.includes("-w")
				? JSON.stringify({ refresh_token: secret })
				: '"acct"<blob>="agent"';
			return { status: 0, stdout, stderr: "" };
		}) as unknown as typeof childProcess.spawnSync);
		try {
			const store = keychainStore("Agent credentials");
			store?.write({ refresh_token: secret });
			store?.write(undefined);
		} finally {
			spawn.mockRestore();
		}
		const write = calls.find(({ args }) => args[0] === "-i");
		expect(
			calls.some(({ args }) => args[0] === "delete-generic-password"),
		).toBe(true);
		for (const { args, options } of calls) {
			expect(args.join(" ")).not.toContain("private-refresh");
			const timeout = options.timeout ?? 0;
			expect(timeout).toBeGreaterThan(0);
			expect(timeout).toBeLessThanOrEqual(10_000);
		}
		expect(write?.options.input).toBe(
			String.raw`"add-generic-password" "-U" "-s" "Agent credentials" "-a" "agent" "-w" "{\"refresh_token\":\"private-refresh-\\\"quoted\\\"\"}"` +
				"\n",
		);
	});
});

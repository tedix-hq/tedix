import { describe, expect, it, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { keychainStore } from "./agent-host-credential-stores";
import { revokeAgentHostGrants } from "./agent-host-grant";
import { readAgentHostProfile } from "./agent-host-profile";
import { TEDIX_CONNECT_MCP_URL } from "./oauth-scope-selection";

const token = (revision: string, aud = TEDIX_CONNECT_MCP_URL) =>
	`e30.${Buffer.from(JSON.stringify({ aud, token_type: "access_token", dci: "shared-consent", tedixConsentRevision: revision })).toString("base64url")}.signature`;

describe("checking an agent's Tedix account", () => {
	it("refuses ambiguous or changed credentials rather than reporting the wrong account", async () => {
		const credential = (name: string) => ({
			accessToken: token(name),
			refreshToken: "private-refresh",
		});
		let stored = credential("before");
		const store = { read: () => stored, write: () => {} };
		await expect(
			readAgentHostProfile("devin", {
				stores: [store, { read: () => credential("other"), write: () => {} }],
				fetcher: async () => {
					throw new Error("Must not call with an ambiguous sign-in");
				},
			}),
		).rejects.toThrow("Could not identify one Tedix sign-in");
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
		).rejects.toThrow("sign-in in opencode changed");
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
			).rejects.toThrow("connection was kept");
			expect(writes).toBe(0);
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
		expect(calls.map(({ args }) => args[0])).toEqual([
			"find-generic-password",
			"find-generic-password",
			"-i",
			"delete-generic-password",
		]);
		for (const { args, options } of calls) {
			expect(args.join(" ")).not.toContain("private-refresh");
			expect(options.timeout).toBe(10_000);
		}
		expect(String(calls[2]?.options.input)).toBe(
			'"add-generic-password" "-U" "-s" "Agent credentials" "-a" "agent" "-w" "{\\"refresh_token\\":\\"private-refresh-\\\\\\"quoted\\\\\\"\\"}"\n',
		);
	});
});

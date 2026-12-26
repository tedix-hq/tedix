import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CACHE_TTLS_MS } from "./context-cache";
import { recallForSituation, runSituationalRecall } from "./situational-recall";
import type { HookDeps } from "./hook-io";
const org = "11111111-1111-4111-8111-111111111111";

it("isolates recall catalogs by owner, organization, gateway, repository and harness", async () => {
	const dir = mkdtempSync(join(tmpdir(), "recall-scopes-"));
	let loginId = "owner-one";
	let origin = "https://github.com/example/one";
	let gateway = "https://one.invalid/mcp";
	let organization = "one";
	let credentialOrganizationId = org;
	let responseOrg = org;
	let requests = 0;
	let now = new Date("2026-11-23T00:00:00Z");
	const deps: HookDeps = {
		now: () => now,
		cwd: dir,
		env: { TEDIX_CONFIG_DIR: dir },
		stdin: "{}",
		write: () => {},
		read: async (args) => {
			if (args[0] === "setup")
				return {
					status: "bound",
					root: dir,
					workspace: "example",
					org: organization,
					mcpUrl: gateway,
					origin,
					credentialOrganizationId,
				};
			if (args.includes("auth"))
				return {
					workspace: "example",
					wouldUse: "stored-login",
					mcpUrl: gateway,
					storedLogin: { org: organization, loginId },
				};
			requests++;
			return {
				organizationId: responseOrg,
				matched: 0,
				truncated: false,
				lessons: [],
			};
		},
	};
	try {
		const recall = (harness = "codex") =>
			recallForSituation(deps, { paths: [] }, { harness });
		const expectFreshRead = async (harness?: string) => {
			requests = 0;
			await recall(harness);
			expect(requests).toBe(1);
		};
		await Promise.all([recall(), recall()]);
		expect(requests).toBe(1);

		loginId = "owner-two";
		await expectFreshRead();
		organization = "two";
		await expectFreshRead();
		gateway = "https://two.invalid/mcp";
		await expectFreshRead();
		origin = "https://github.com/example/two";
		await expectFreshRead();
		await expectFreshRead("claude-code");

		credentialOrganizationId = "22222222-2222-4222-8222-222222222222";
		requests = 0;
		await expect(recall()).rejects.toThrow();
		expect(requests).toBe(1);
		responseOrg = credentialOrganizationId;
		now = new Date(+now + CACHE_TTLS_MS["recall-failure"] + 1);
		await expectFreshRead();
		await recall();
		expect(requests).toBe(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("shows a lesson once per chat, and only for the action it is about", async () => {
	const dir = mkdtempSync(join(tmpdir(), "recall-once-"));
	const gateway = "https://one.invalid/mcp";
	const run = async (tool_input: object, agent_id?: string) => {
		const lines: string[] = [];
		await runSituationalRecall({
			cwd: dir,
			env: { TEDIX_CONFIG_DIR: dir },
			stdin: JSON.stringify({
				session_id: org,
				agent_id,
				tool_name: "command" in tool_input ? "Bash" : "Edit",
				tool_input,
			}),
			write: (line) => lines.push(line),
			read: async (args) =>
				args[0] === "setup"
					? {
							status: "bound",
							root: dir,
							workspace: "example",
							org: "one",
							mcpUrl: gateway,
						}
					: args.includes("auth")
						? {
								workspace: "example",
								wouldUse: "stored-login",
								mcpUrl: gateway,
								storedLogin: { org: "one", loginId: "owner" },
							}
						: {
								organizationId: org,
								matched: 1,
								truncated: false,
								lessons: [
									{
										id: "aaaaaaaa-1111-4111-8111-111111111111",
										shortId: "aaaaaaaa",
										text: "Write guides plainly.",
										scope: { repo: "general", harness: "general", topic: "x" },
										updatedAt: null,
										triggers: {
											pathGlobs: ["docs/**"],
											commands: ["docs:check"],
											keywords: ["docs"],
										},
									},
								],
							},
		});
		return lines.length;
	};
	try {
		// Searching or reading the guides is not writing one.
		expect(await run({ command: "node x.js docs/a.md > docs.txt" })).toBe(0);
		// Two calls side by side show it once between them.
		expect(
			await Promise.all([
				run({ file_path: join(dir, "docs/a.md") }),
				run({ command: "bun run docs:check" }),
			]).then(([a, b]) => a + b),
		).toBe(1);
		expect(await run({ file_path: join(dir, "docs/b.md") })).toBe(0);
		// A subagent has not seen it.
		expect(await run({ file_path: join(dir, "docs/b.md") }, "helper")).toBe(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CACHE_TTLS_MS } from "./context-cache";
import { recallForSituation } from "./situational-recall";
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
			recallForSituation(deps, {}, { harness });
		await Promise.all(Array.from({ length: 4 }, () => recall()));
		expect(requests).toBe(1);
		loginId = "owner-two";
		await recall();
		expect(requests).toBe(2);
		organization = "two";
		await recall();
		expect(requests).toBe(3);
		gateway = "https://two.invalid/mcp";
		await recall();
		expect(requests).toBe(4);
		origin = "https://github.com/example/two";
		await recall();
		expect(requests).toBe(5);
		await recall("claude-code");
		expect(requests).toBe(6);
		credentialOrganizationId = "22222222-2222-4222-8222-222222222222";
		await expect(recall()).rejects.toThrow("organization differs");
		responseOrg = credentialOrganizationId;
		now = new Date(+now + CACHE_TTLS_MS["recall-failure"] + 1);
		await recall();
		expect(requests).toBe(8);
		// A mismatched response was not cached; a later correct read recovers.
		await recall();
		expect(requests).toBe(8);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

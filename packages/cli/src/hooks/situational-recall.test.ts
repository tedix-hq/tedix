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

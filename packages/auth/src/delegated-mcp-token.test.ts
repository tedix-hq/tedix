import { describe, expect, it } from "vite-plus/test";
import {
	issueDelegatedMcpToken,
	verifyDelegatedMcpToken,
} from "./delegated-mcp-token";

const input = {
	secret: "test-service-secret",
	audience: "https://tedix-unified.mcp.tedix.dev/mcp",
	runId: "child-run",
	homeRunId: "home-run",
	workItemId: "work-item",
	tediId: "tedi-1",
	organizationId: "org-1",
	scopes: ["mcp:apps.read", "mcp:content.write"],
	now: 1_780_000_000,
};

describe("delegated MCP token", () => {
	it("binds the audience, run, work, tedi and organization", async () => {
		const { token, expiresAt } = await issueDelegatedMcpToken(input);
		expect(expiresAt).toBe(input.now + 180);
		expect(await verifyDelegatedMcpToken(token, input)).toMatchObject({
			audience: input.audience,
			runId: input.runId,
			homeRunId: input.homeRunId,
			workItemId: input.workItemId,
			tediId: input.tediId,
			organizationId: input.organizationId,
			scopes: input.scopes,
		});
		await expect(
			verifyDelegatedMcpToken(token, {
				...input,
				audience: "https://other.mcp.tedix.dev/mcp",
			}),
		).rejects.toThrow();
		await expect(
			verifyDelegatedMcpToken(token, { ...input, secret: "forged" }),
		).rejects.toThrow();
		await expect(
			verifyDelegatedMcpToken(token, { ...input, now: input.now + 181 }),
		).rejects.toThrow();
	});

	it("carries the issuer's Work scopes while refusing wildcard authority", async () => {
		const { token } = await issueDelegatedMcpToken({
			...input,
			scopes: ["mcp:work.read", "mcp:work.write"],
		});
		expect((await verifyDelegatedMcpToken(token, input)).scopes).toEqual([
			"mcp:work.read",
			"mcp:work.write",
		]);
		for (const scope of ["mcp:*", "*"]) {
			await expect(
				issueDelegatedMcpToken({ ...input, scopes: [scope] }),
			).rejects.toThrow();
		}
	});
});

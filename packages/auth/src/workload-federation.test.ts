import { generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { exchangeGithubActionsWorkloadToken } from "./workload-identity";
import { GITHUB_ACTIONS_OIDC_ISSUER } from "./workload-oidc";

const config = {
	clientId: "shared-workload-client",
	resource: "https://example.mcp.tedix.dev/mcp",
	repository: "example/project",
	ref: "refs/heads/main",
	workflowRef: "example/project/.github/workflows/ci.yml@refs/heads/main",
	expectedSubject: "repo:example/project:ref:refs/heads/main",
	scopes: ["mcp:work.read"],
};
const now = () => Math.floor(Date.now() / 1000);
async function assertion(overrides: Record<string, unknown> = {}) {
	const { privateKey } = await generateKeyPair("RS256");
	return new SignJWT({
		iss: GITHUB_ACTIONS_OIDC_ISSUER,
		aud: config.clientId,
		sub: config.expectedSubject,
		jti: "unique-run",
		iat: now(),
		exp: now() + 300,
		repository: config.repository,
		ref: config.ref,
		workflow_ref: config.workflowRef,
		...overrides,
	})
		.setProtectedHeader({ alg: "RS256", kid: "github-key" })
		.sign(privateKey);
}
async function response(overrides: Record<string, unknown> = {}) {
	const token = await new SignJWT({
		iss: "https://api.descope.com/v1/apps/agentic/Ptest/RSexample",
		aud: config.resource,
		sub: "workload-identity",
		azp: config.clientId,
		scope: config.scopes.join(" "),
		tedixWorkloadFederation: true,
		iat: now(),
		exp: now() + 300,
		...overrides,
	})
		.setProtectedHeader({ alg: "HS256" })
		.sign(new TextEncoder().encode("fixture-only-key"));
	return Response.json({
		access_token: token,
		expires_in: 300,
		token_type: "Bearer",
	});
}
afterEach(() => vi.unstubAllGlobals());

describe("Descope workload federation", () => {
	it("rejects an overbroad issued token", async () => {
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValue(
					await response({ scope: "mcp:work.read mcp:work.admin" }),
				),
		);
		await expect(
			exchangeGithubActionsWorkloadToken(await assertion(), config),
		).rejects.toThrow();
	});
	it("fails closed on issuer rejection without retry or credential fallback", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValue(
				new Response("private-provider-body", { status: 401 }),
			);
		vi.stubGlobal("fetch", fetch);
		await expect(
			exchangeGithubActionsWorkloadToken(await assertion(), config),
		).rejects.toMatchObject({ code: "invalid_token" });
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

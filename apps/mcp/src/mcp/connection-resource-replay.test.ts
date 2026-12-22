import { afterEach, expect, it, vi } from "vite-plus/test";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";

afterEach(() => {
	vi.unstubAllGlobals();
});

it("stops an external write before provider access when the connection denies it", async () => {
	const provider = vi.fn();
	vi.stubGlobal("fetch", provider);
	const denyToken = vi.fn(async () =>
		Response.json({ message: "Outside allowed resources" }, { status: 403 }),
	);
	const ctx = {
		appId: "source-app",
		app: {
			id: "source-app",
			slug: "github-test",
			name: "GitHub",
			organizationId: "org-example",
		},
		appCapabilities: {},
		env: { ENVIRONMENT: "test", API_SERVICE: { fetch: denyToken } },
		config: {
			transport: "external",
			method: "PATCH",
			baseUrl: "https://api.github.com",
			endpoint: "/repos/{owner}/{repo}/issues/{issue_number}",
			auth: {
				type: "connection",
				connectionId: "github",
				credentialScope: "tenant",
			},
		},
		toolId: "update_issue",
		requestId: "test-request",
		callerIdentity: {
			authType: "oauth",
			organizationId: "org-example",
			userId: "user-example",
			homeApprovedCall: true,
		},
	} as unknown as ToolExecutionContext<ToolConfig>;

	const result = await new ToolHandler().execute(
		{ owner: "example", repo: "repo-y", issue_number: 1, title: "Updated" },
		ctx,
	);

	expect(denyToken).toHaveBeenCalledWith(
		expect.objectContaining({
			url: expect.stringMatching(/\/connections\/fetchOrgToken$/),
		}),
	);
	expect(result.status).toBe(403);
	expect(provider).not.toHaveBeenCalled();
});

import { expect, it } from "vite-plus/test";
import { resolveConnectionResourceAccess } from "./connection-resource-policy";

it("refuses credentials embedded in the official provider URL", () => {
	const url = new URL("https://api.githubcopilot.com/mcp/");
	url.username = "fixture";
	url.password = "fixture";
	expect(
		resolveConnectionResourceAccess({
			allowedResources: [
				{ resourceType: "github_repository", resourceId: "example/repo-x" },
			],
			providerId: "github",
			config: {
				transport: "mcp",
				mcpToolName: "issue_write",
				mcpServerUrl: url.href,
				auth: { type: "connection", connectionId: "github" },
			},
			arguments: {
				owner: "example",
				repo: "repo-x",
				method: "update",
				issue_number: 1,
				title: "Updated",
			},
		}).allowed,
	).toBe(false);
});

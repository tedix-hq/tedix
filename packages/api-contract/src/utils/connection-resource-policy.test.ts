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

it("binds discovered Google Tasks tools to a concrete, case-sensitive list through replay", () => {
	const limits = (resourceId: string) => [
		{ resourceType: "google_task_list", resourceId },
	];
	const config = {
		transport: "external",
		auth: { type: "connection", connectionId: "google-tasks" },
		baseUrl: "https://tasks.googleapis.com",
		endpoint: "tasks/v1/lists/:tasklist/tasks",
		method: "GET",
		googleDiscovery: {
			service: "tasks",
			version: "v1",
			methodId: "tasks.tasks.list",
		},
	};
	const input = {
		providerId: "google-tasks",
		config,
		allowedResources: limits("ABC"),
	};
	expect(resolveConnectionResourceAccess(input).allowed).toBe(true);
	const read = { ...input, arguments: { tasklist: "ABC" } };
	expect(resolveConnectionResourceAccess(read).resourceId).toBe("ABC");
	expect(
		resolveConnectionResourceAccess({
			...read,
			additionalLimits: [limits("abc")],
		}).allowed,
	).toBe(false);
	expect(
		resolveConnectionResourceAccess({
			...read,
			config: { ...config, pathParamCase: { tasklist: "lower" } },
		}).allowed,
	).toBe(false);
	const write = {
		...input,
		config: {
			...config,
			googleDiscovery: {
				...config.googleDiscovery,
				methodId: "tasks.tasks.insert",
			},
			method: "POST",
			requestContentType: "application/json",
			requestBodyParam: "body",
		},
		arguments: { tasklist: "ABC", body: { title: "Water plants" } },
	};
	expect(resolveConnectionResourceAccess(write).allowed).toBe(true);
	for (const args of [
		{ ...write.arguments, tasklist: "abc" },
		{ ...write.arguments, destinationTasklist: "other" },
		{ ...write.arguments, body: { title: "a", deleted: true } },
	]) {
		expect(
			resolveConnectionResourceAccess({ ...write, arguments: args }).allowed,
		).toBe(false);
	}
});

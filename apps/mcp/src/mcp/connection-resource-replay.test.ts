import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveConnectionResourceAccess } from "@tedix/api-contract/utils/connection-resource-policy";
import type { ConnectionAllowedResources } from "@tedix/api-contract/schemas/connection-credentials";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";
import { resetUpstreamEraCache } from "./upstream-era-cache";

afterEach(() => {
	vi.unstubAllGlobals();
	resetUpstreamEraCache();
});

const args = {
	owner: "example",
	repo: "repo-x",
	method: "update",
	issue_number: 1,
	title: "Updated",
};
const sourceConfig = {
	transport: "mcp",
	mcpServerUrl: "https://api.githubcopilot.com/mcp/",
	mcpToolName: "issue_write",
	auth: {
		type: "connection",
		connectionId: "github",
		credentialScope: "tenant",
	},
};

function fixture({
	aggregate = false,
	tedi = false,
	named = false,
	pause = false,
	revoke = false,
} = {}) {
	let allowedResources: ConnectionAllowedResources = [
		{ resourceType: "github_repository", resourceId: "example/repo-x" },
	];
	let writes = 0;
	let calls = 0;
	const api = vi.fn(async (request: Request) => {
		if (request.url.includes("resolveToolGateway"))
			return Response.json({ json: { gateway: null } });
		const input = (
			(await request.json()) as {
				json: { delegatedToolUse: { appId: string; arguments: unknown } };
			}
		).json;
		expect(input.delegatedToolUse.appId).toBe("source-app");
		expect(request.headers.get("X-Tedix-Mcp-Tool-Id")).toBe("update_issue");
		const decision = resolveConnectionResourceAccess({
			allowedResources,
			providerId: "github",
			config: sourceConfig,
			arguments: input.delegatedToolUse.arguments,
		});
		return decision.allowed
			? Response.json({ json: { accessToken: "test-token" } })
			: Response.json(
					{ message: "Outside allowed resources" },
					{ status: 403 },
				);
	});
	const provider = vi.fn(async (_input: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body));
		if (body.method === "server/discover")
			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				result: {
					resultType: "complete",
					supportedVersions: ["2026-07-28"],
					capabilities: { tools: {} },
				},
			});
		if (body.method === "tools/call") {
			calls++;
			if (pause && calls === 1) {
				if (revoke) allowedResources = [];
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						resultType: "input_required",
						inputRequests: {
							approval: {
								type: "elicitation",
								mode: "form",
								message: "Confirm",
								requestedSchema: {
									type: "object",
									properties: {
										reason: { type: "string", default: "approved" },
									},
									required: ["reason"],
								},
							},
						},
						requestState: "pending-x",
					},
				});
			}
			writes++;
		}
		return Response.json({
			jsonrpc: "2.0",
			id: body.id,
			result: {
				resultType: "complete",
				content: [{ type: "text", text: "updated" }],
			},
		});
	});
	vi.stubGlobal("fetch", provider);
	const ctx = {
		appId: aggregate ? "gateway-app" : "source-app",
		app: {
			id: "source-app",
			slug: "github-test",
			name: "GitHub",
			organizationId: "org-example",
		},
		appCapabilities: {},
		env: { ENVIRONMENT: "test", API_SERVICE: { fetch: api } },
		config: {
			...sourceConfig,
			...(named
				? {
						auth: {
							...sourceConfig.auth,
							connectionInstanceId: "10000000-0000-4000-8000-000000000001",
						},
					}
				: {}),
			...(aggregate ? { _sourceAppId: "source-app" } : {}),
		},
		toolId: aggregate ? "github__update_issue" : "update_issue",
		requestId: "test-request",
		callerIdentity: {
			authType: tedi ? "tedi" : "oauth",
			organizationId: "org-example",
			...(tedi ? { tediId: "tedi-example" } : { userId: "user-example" }),
			homeApprovedCall: true,
		},
	} as unknown as ToolExecutionContext<ToolConfig>;
	return {
		ctx,
		api,
		provider,
		revoke: () => {
			allowedResources = [];
		},
		writes: () => writes,
		calls: () => calls,
	};
}

describe("repository policy across gateway transports and approval replay", () => {
	it("refuses an unreviewed external transport before provider access", async () => {
		const f = fixture();
		f.ctx.config = {
			...f.ctx.config,
			transport: "external",
			method: "PATCH",
			baseUrl: "https://api.github.com",
			endpoint: "/repos/{owner}/{repo}/issues/{issue_number}",
		} as ToolConfig;
		f.api.mockImplementation(async () =>
			Response.json(
				{ message: "Unsupported resource boundary" },
				{ status: 403 },
			),
		);
		expect(
			(await new ToolHandler().execute({ ...args, repo: "repo-y" }, f.ctx))
				.status,
		).toBe(403);
		expect(f.provider).not.toHaveBeenCalled();
	});
});

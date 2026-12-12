import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { describe, expect, it, vi } from "vite-plus/test";
import { ToolHandler, type ToolExecutionContext } from "./handler";

describe("public-egress secret scanning", () => {
	const context = (mode: "block" | "warn") => {
		const catalogTransport = vi.fn(async () => ({ results: [] }));
		const ctx = {
			apiClient: {
				mcpGovernance: {
					resolveSecretEgressPolicy: vi.fn(async () => ({ mode })),
				},
			},
			publicEgress: true,
			appId: "app",
			app: {
				id: "app",
				slug: "tickets",
				name: "Tickets",
				domain: null,
				organizationId: "org",
			},
			appCapabilities: {},
			env: { ENVIRONMENT: "test" },
			config: { transport: "catalog", endpoint: "catalog/search" },
			catalogTransport,
			toolId: "create_public_ticket",
			requestId: "request",
		} as unknown as ToolExecutionContext<ToolConfig>;
		return { catalogTransport, ctx };
	};

	it("blocks a nested token and names only the matched pattern", async () => {
		const { catalogTransport, ctx } = context("block");
		const token = ["ghp", "0123456789abcdefghij0123"].join("_");
		const result = await new ToolHandler().execute(
			{ payload: { body: `ticket text ${token}` } },
			ctx,
		);
		expect(result).toMatchObject({
			status: 403,
			data: { code: "SECRET_EGRESS_DENIED", retryable: false },
		});
		expect((result.data as { error: string }).error).toContain(
			'"catalog" transport',
		);
		expect(JSON.stringify(result)).toContain("GitHub token");
		expect(JSON.stringify(result)).not.toContain(token);
		expect(ctx.secretEgressDecision).toMatchObject({
			gate: "secret_egress",
			gateDecision: "deny",
			secretPattern: "GitHub token",
		});
		expect(catalogTransport).not.toHaveBeenCalled();
	});

	it("scans a third-party transport even when the tool is not flagged publicEgress", async () => {
		const { ctx } = context("block");
		(ctx as { publicEgress?: boolean }).publicEgress = false;
		(ctx as { config: ToolConfig }).config = {
			transport: "mcp",
			endpoint: "search_repositories",
		} as unknown as ToolConfig;
		const token = ["ghp", "0123456789abcdefghij0123"].join("_");
		const result = await new ToolHandler().execute(
			{ query: `tedix ${token}` },
			ctx,
		);
		expect(result).toMatchObject({
			status: 403,
			data: { code: "SECRET_EGRESS_DENIED" },
		});
		expect((result.data as { error: string }).error).toContain(
			'"mcp" transport',
		);
	});
});

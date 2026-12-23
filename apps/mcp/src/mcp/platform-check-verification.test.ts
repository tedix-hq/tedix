import { expect, it } from "vite-plus/test";
import { isMcpToolVisibleToCaller } from "@tedix/mcp-shared/auth/tool-scopes";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import { projectPlatformCheckFixture } from "./platform-check-verification";
import type { ApprovalContext } from "./governance";

it("publishes the wire confirmation schema and exercises refusal without elicit or dispatch authority", async () => {
	const tool = buildHomeSurfaceTools().find(
		({ toolId }) => toolId === "home__verify_platform_check",
	)!;
	const caller = {
		authType: "external_agent" as const,
		scopes: ["mcp:work.read"],
	};
	expect(
		isMcpToolVisibleToCaller(tool, "home", {}, caller, {
			fallbackOnAuthenticatedAuthMode: true,
		}),
	).toBe(true);
	const result = await projectPlatformCheckFixture(
		{ callerIdentity: caller } as unknown as ApprovalContext,
		{
			auditId: "fixture-audit",
			tools: [
				{
					toolId: "decommission_tedis",
					annotations: { destructiveHint: true },
					inputSchema: {
						type: "object",
						properties: { tediId: { type: "string" } },
						required: ["tediId"],
					},
				},
			],
			billing: {
				organizationId: "test-org",
				availableCount: 1,
				historyCount: 1,
			},
		},
	);
	expect(result.tools[0]).toMatchObject({
		inputSchema: {
			properties: {
				confirmDestructive: { type: "boolean" },
				reason: { type: "string" },
			},
			required: ["tediId"],
		},
		confirmation: {
			refusedWithoutApproval: true,
			rejectsAgentSelfConfirmation: true,
		},
	});
});

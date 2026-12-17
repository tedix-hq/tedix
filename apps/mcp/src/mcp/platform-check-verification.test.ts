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
		authType: "external_agent",
		scopes: ["mcp:work.read"],
	} as const;
	expect(
		isMcpToolVisibleToCaller(
			tool,
			"home",
			{},
			{ ...caller, scopes: [...caller.scopes] },
			{
				fallbackOnAuthenticatedAuthMode: true,
			},
		),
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
	expect(result.tools).toEqual([
		expect.objectContaining({
			callable: "platform.decommission_tedis",
			inputSchema: expect.objectContaining({
				properties: expect.objectContaining({
					confirmDestructive: expect.objectContaining({ type: "boolean" }),
					reason: expect.objectContaining({ type: "string" }),
				}),
				required: ["tediId"],
			}),
			confirmation: {
				refusedWithoutApproval: true,
				rejectsAgentSelfConfirmation: true,
			},
		}),
	]);
});

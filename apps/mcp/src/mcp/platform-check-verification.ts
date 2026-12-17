import { PlatformCheckFixtureSchema } from "@tedix/api-contract/schemas/platform-check-verification";
import { withFieldSelectionSchema } from "@tedix/api-contract/utils/tool-field-selection-schema";
import { sanitizeToolName } from "@cloudflare/codemode";
import { withDestructiveApprovalSchema } from "./destructive-approval-schema";
import {
	checkStatelessConfirmation,
	requestDestructiveConfirmation,
} from "./approval-confirmation";
import type { ApprovalContext } from "./governance";

export async function projectPlatformCheckFixture(
	agent: Pick<ApprovalContext, "server" | "callerIdentity">,
	payload: unknown,
) {
	const fixture = PlatformCheckFixtureSchema.parse(payload);
	if (agent.callerIdentity?.authType !== "external_agent")
		throw new Error("Platform verification requires an external agent");

	// The production confirmation stages run without a dispatcher, approval
	// replay, or elicitation. The probe cannot call or approve a platform tool.
	const probe = { server: agent.server, callerIdentity: agent.callerIdentity };
	const tools = await Promise.all(
		fixture.tools.map(async (tool) => {
			const annotations = tool.annotations ?? undefined;
			const destructive = annotations?.destructiveHint === true;
			const approvalTool = { toolId: tool.toolId, title: tool.toolId };
			const refused =
				destructive &&
				(
					await requestDestructiveConfirmation(probe, approvalTool, {
						allowSyncMrtr: false,
					})
				)?.isError === true;
			const selfConfirmation = destructive
				? checkStatelessConfirmation(
						probe,
						approvalTool,
						{
							args: {
								confirmDestructive: true,
								reason: "Platform Check probe",
							},
						},
						null,
					)
				: undefined;
			return {
				callable: `platform.${sanitizeToolName(tool.toolId)}`,
				annotations,
				inputSchema: withFieldSelectionSchema(
					withDestructiveApprovalSchema(tool, annotations),
				),
				...(destructive && {
					confirmation: {
						refusedWithoutApproval: refused,
						rejectsAgentSelfConfirmation:
							selfConfirmation === undefined ||
							selfConfirmation?.isError === true,
					},
				}),
			};
		}),
	);
	return { ...fixture, tools };
}

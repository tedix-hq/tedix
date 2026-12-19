import type { KernelConversationRow } from "@tedix/db/queries/kernel-conversations/reads";
import type { listConversationArtifactPins } from "@tedix/db/queries/conversation-artifact-pins";
import type { listConversationCapabilities } from "@tedix/db/queries/conversation-capabilities";
import type { listConversationSessionPolicies } from "@tedix/db/queries/conversation-session-policies";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";

type ConversationPinRows = Awaited<
	ReturnType<typeof listConversationArtifactPins>
>;

interface ProjectionRuntime {
	readKernelConversationProjection(
		scope: { organizationId: string; workspaceId: string },
		input: {
			conversationId: string;
			userId: string;
			includePins: boolean;
			includePolicy?: boolean;
		},
	): Promise<
		| {
				conversation: KernelConversationRow;
				pins?: ConversationPinRows;
				policy?: {
					capabilities: Awaited<
						ReturnType<typeof listConversationCapabilities>
					>;
					sessionPolicies: Awaited<
						ReturnType<typeof listConversationSessionPolicies>
					>;
				};
		  }
		| "disabled"
		| null
	>;
}

/** The caller must already have checked the conversation ACL. */
export async function readWorkspaceConversationProjection(
	context: BaseContext,
	conversation: KernelConversationRow | undefined,
	includePins = false,
	includePolicy = false,
) {
	if (
		!conversation?.workspaceId ||
		context.authType !== "user" ||
		!context.user?.sub
	)
		return undefined;
	const runtime = context.env.WORKSPACE_RUNTIME as unknown as
		| Partial<ProjectionRuntime>
		| undefined;
	if (!runtime?.readKernelConversationProjection) return undefined;
	const result = await runtime.readKernelConversationProjection(
		{
			organizationId: conversation.organizationId,
			workspaceId: conversation.workspaceId,
		},
		{
			conversationId: conversation.conversationId,
			userId: context.user.sub,
			includePins,
			includePolicy,
		},
	);
	if (result === "disabled") return undefined;
	if (!result)
		throw createError(ErrorCodes.NOT_FOUND, "Workspace conversation not found");
	return result;
}

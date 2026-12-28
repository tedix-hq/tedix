import { call } from "@orpc/server";
import type { EnqueueHomeMessageInputSchema } from "@tedix/api-contract/schemas/kernel-runtime";
import type { z } from "zod";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/context";
import { requireWorkspaceRuntime } from "./workspace-runtime";

export type StartTediRunInChatInput = {
	organizationId: string;
	workspaceId: string;
	/** The person who pressed Start, as the workspace knows them. */
	userId: string;
	tediId: string;
	workItemId: string;
	/** The chat's name and what the person asked for, as the chat shows them. */
	title: string;
	text: string;
	/** What the tedi is told. */
	content: string;
	/** A UUID. It names the run and the chat, so a repeat starts nothing twice. */
	idempotencyKey: string;
	metadata?: z.input<typeof EnqueueHomeMessageInputSchema>["metadata"];
};

/**
 * Starts a tedi on an accepted Work Item and opens a chat for it in the
 * workspace. The run is started first: a chat that cannot be opened never
 * loses it, the caller links to the Work Item instead (`conversationId` null).
 */
export async function startTediRunInChat(
	context: BaseContext,
	input: StartTediRunInChatInput,
) {
	const { startWorkspaceChatRun } =
		await import("../rpc/routers/kernel-runtime/message-enqueue");
	const chatId = input.idempotencyKey;
	const conversationId = `ws:${input.workspaceId}:${chatId}`;
	const started = await call(
		startWorkspaceChatRun,
		{
			organizationId: input.organizationId,
			conversationId,
			content: input.content,
			delegateToTediId: input.tediId,
			idempotencyKey: input.idempotencyKey,
			executionPolicy: "normal",
			metadata: { ...input.metadata, workItemId: input.workItemId },
		},
		{ context },
	);
	const opened = await Promise.resolve()
		.then(() =>
			requireWorkspaceRuntime(context.env).openStartedRun(
				{
					organizationId: input.organizationId,
					workspaceId: input.workspaceId,
				},
				{
					chatId,
					actorId: input.userId,
					text: input.text,
					workItemId: input.workItemId,
					title: input.title,
					requestedAt: started.run.createdAt,
				},
			),
		)
		.catch((error: unknown) => {
			console.warn("workspace_tedi_run_chat_not_opened", {
				workspaceId: input.workspaceId,
				workItemId: input.workItemId,
				runId: started.run.id,
				exception: safeExceptionTopology(error),
			});
			return null;
		});
	return {
		runId: started.run.id,
		status: started.status,
		conversationId: opened ? conversationId : null,
	};
}

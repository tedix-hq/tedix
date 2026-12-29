import { privateChatsTarget, refused } from "./os-chat-import";
import { directReadMarkdown } from "./direct-read-markdown";
import { callReadOnlyTool } from "./kernel-runtime/direct-read";
import {
	classifiedDirectReadFailure,
	unwrapDirectReadToolResult,
} from "./kernel-runtime/direct-read-receipt";
import { authorOs } from "./workspace-library-guards";

/** The step keeps the start of the raw result; the answer shows it readably. */
const MAX_RAW_RESULT = 4_000;

/** `/read`: one read-only tool, saved as a new chat in private Chats. */
export const startRead = authorOs.conversations.startRead.handler(
	async ({ context, input }) => {
		const { runtime, scope, userId } = await privateChatsTarget(context);
		const { requestId: conversationId, appSlug, toolName } = input;
		const args = Object.keys(input.arguments).length
			? ` ${JSON.stringify(input.arguments)}`
			: "";
		const startedAt = Date.now();
		const outcome = await callReadOnlyTool(context, scope.organizationId, input)
			.then((result) => {
				const data = unwrapDirectReadToolResult(result, toolName);
				return {
					status: "ok" as const,
					reply: directReadMarkdown(data),
					result: (
						(typeof data === "string" ? data : JSON.stringify(data)) ?? ""
					).slice(0, MAX_RAW_RESULT),
				};
			})
			.catch((error: unknown) => ({
				status: "error" as const,
				reply: `Read failed: ${classifiedDirectReadFailure(error).message}`,
			}));
		const saved = await runtime.saveChatRead(scope, userId, {
			conversationId,
			tool: `${appSlug}.${toolName}`,
			text: `/read ${appSlug}.${toolName}${args}`,
			durationMs: Date.now() - startedAt,
			withoutMemory: input.withoutMemory,
			...outcome,
		});
		if (!saved) throw refused("not_private");
		return { workspaceId: scope.workspaceId, conversationId };
	},
);

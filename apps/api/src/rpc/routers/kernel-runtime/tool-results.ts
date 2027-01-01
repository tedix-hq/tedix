import { findAskedConversation } from "../../../services/asked-chat";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	literalSearch,
	readKernelToolResult,
	utf8Page,
} from "../../../services/kernel-tool-result-retention";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { resolveOrganizationId } from "../kernel/runtime-shared";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { authed } from "./procedures";

export const readToolResultRoute = authed.readToolResult
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		await ensureHomeConversationAccess(context, {
			organizationId,
			conversationId,
			required: "read",
		});
		if (input.mode === "search" && !input.query)
			throw createError(ErrorCodes.BAD_REQUEST, "Search query is required");
		const retained = await readKernelToolResult({
			db: context.db,
			bucket: context.env.TEDI_R2_BUCKET,
			organizationId,
			conversationId,
			id: input.resultId,
			sha256: input.sha256,
		}).catch((error) => {
			console.error("[Kernel Runtime] Retained result read failed", {
				exception: safeExceptionTopology(error),
			});
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Retained result read failed",
			);
		});
		if (!retained)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Retained tool result is unavailable or expired",
			);
		const selected =
			input.mode === "search"
				? literalSearch(retained.text, input.query!, input.offset)
				: { ...utf8Page(retained.text, input.offset), matchOffset: null };
		return {
			resultId: input.resultId,
			sha256: input.sha256,
			byteSize: retained.byteSize,
			content: selected.content,
			matchOffset: selected.matchOffset,
			nextOffset: selected.nextOffset,
		};
	});

import { ORPCError } from "@orpc/server";
import { AUTHZ } from "../../orpc-authorization";
import { requireOrgId } from "../../org-scope";
import { authed } from "./procedures";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import { readPayloadAttachments } from "../cognitive-runtime/runtime-event-cursors";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { resolveOrganizationId } from "../kernel/runtime-shared";
import {
	resolveHomeAttachments,
	storeHomeAttachment,
} from "./attachment-storage";

/** Uploads use HTTP oRPC, not the size-limited realtime chat socket. */
export const uploadAttachmentRoute = authed.uploadAttachment
	.use(AUTHZ.homeUse)
	.handler(({ context, input }) =>
		storeHomeAttachment(
			context.env.TEDI_R2_BUCKET,
			requireOrgId(context),
			input,
		),
	);

/** A stored file's contents, for someone who can read the chat it was sent in. */
export const readAttachmentRoute = authed.readAttachment
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, undefined);
		await ensureHomeConversationAccess(context, {
			conversationId: input.conversationId,
			organizationId,
			required: "read",
		});
		// Only a file named by a message of this chat is ever opened.
		const rows = await listKernelRuntimeEvents(context.db, {
			organizationId,
			conversationId: input.conversationId,
			kinds: ["message.received", "message.completed"],
			createdBefore: input.sentAt,
			createdBeforeId: "\uffff",
			order: "desc",
			limit: 20,
		});
		const row = rows.find(
			(event) => (event.messageId ?? event.id) === input.messageId,
		);
		const stored = readPayloadAttachments(row?.payload ?? undefined)?.[
			input.index
		];
		if (!stored) return { attachment: null };
		if (stored.content.startsWith("data:")) return { attachment: stored };
		try {
			const [attachment] =
				(await resolveHomeAttachments(
					context.env.TEDI_R2_BUCKET,
					organizationId,
					[stored],
				)) ?? [];
			return { attachment: attachment ?? null };
		} catch (error) {
			// A file that is gone or no longer valid cannot be copied again later.
			if (
				error instanceof ORPCError &&
				(error.code === "NOT_FOUND" || error.code === "BAD_REQUEST")
			)
				return { attachment: null };
			throw error;
		}
	});

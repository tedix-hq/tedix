/** Where a mailed attachment belongs: proposed, then filed on a person's yes. */
import * as z from "zod";
import { OsOutputFolderPathSchema } from "./os-output-folder";

const MailboxThreadSchema = z.object({
	tediId: z.uuid(),
	threadId: z.uuid(),
});

export const EmailAttachmentFilingSchema = z.object({
	attachmentId: z.string(),
	messageId: z.string(),
	sender: z.string(),
	originalName: z.string(),
	workspaceId: z.string(),
	workspaceName: z.string(),
	folderPath: z.string().nullable(),
	fileName: z.string(),
	reason: z.string(),
	/** Set once filed; the workspace file that stays linked to this mail. */
	outputId: z.string().nullable(),
});
export type EmailAttachmentFiling = z.infer<typeof EmailAttachmentFilingSchema>;

export const ProposeEmailFilingInputSchema =
	MailboxThreadSchema.strict().describe("One mailbox thread");

export const EmailFilingViewSchema = z.object({
	filings: z.array(EmailAttachmentFilingSchema),
	/** Workspaces the caller can file into, with their folders. */
	workspaces: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			folders: z.array(z.string()),
		}),
	),
	/** Senders of this thread's attachments, and whether they file by themselves. */
	senders: z.array(
		z.object({
			sender: z.string(),
			automatic: z.boolean(),
			/** True once a person has filed something from this sender. */
			canBeAutomatic: z.boolean(),
		}),
	),
});
export type EmailFilingView = z.infer<typeof EmailFilingViewSchema>;

export const FileEmailAttachmentsInputSchema = MailboxThreadSchema.extend({
	items: z
		.array(
			z.object({
				attachmentId: z.uuid(),
				workspaceId: z.uuid(),
				folderPath: OsOutputFolderPathSchema.nullable(),
				fileName: z.string().trim().min(1).max(200),
			}),
		)
		.min(1)
		.max(20),
});

export const SetEmailFilingAutomaticInputSchema = z.object({
	tediId: z.uuid(),
	sender: z.email(),
	automatic: z.boolean(),
});

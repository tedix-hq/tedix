import * as z from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const WORK_GMAIL_DRAFT_TRANSPORT = "work_gmail_draft";
export const REQUEST_WORK_GMAIL_DRAFT = "workItems/requestGmailDraft";

export const WorkGmailDraftContentSchema = z.strictObject({
	subject: z
		.string()
		.min(1)
		.max(200)
		.regex(/^[^\r\n]+$/),
	body: z.string().min(1).max(2000),
});

export const WorkGmailDraftSettingSchema = z.strictObject({
	workItemId: z.uuid(),
	tediId: z.string().min(1).max(128),
	providerAppId: z.string().min(1).max(128),
	connectionInstanceId: z.uuid(),
	contentDigest: digest,
});

export const RequestWorkGmailDraftSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z.uuid(),
	content: WorkGmailDraftContentSchema,
});

export const WorkGmailDraftResultSchema = z.strictObject({
	approvalRequestId: z.uuid(),
	status: z.literal("pending"),
	url: z.url(),
	sent: z.literal(false),
	broadGrantAdded: z.literal(false),
});

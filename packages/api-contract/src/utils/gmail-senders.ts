import * as z from "zod";

export const gmailSendAsPath =
	"settings/sendAs?fields=sendAs(sendAsEmail,isPrimary,verificationStatus,displayName,replyToAddress,treatAsAlias)";
const settings = z.object({
	sendAs: z.array(
		z.object({
			sendAsEmail: z.string(),
			isPrimary: z.boolean().optional(),
			verificationStatus: z.string().optional(),
			displayName: z.string().optional(),
			replyToAddress: z.string().optional(),
			treatAsAlias: z.boolean().optional(),
		}),
	),
});

/** Return only identities Gmail currently offers, never signatures or SMTP settings. */
export function verifiedGmailSenders(value: unknown) {
	return settings
		.parse(value)
		.sendAs.filter(
			(row) =>
				(row.isPrimary === true || row.verificationStatus === "accepted") &&
				z.email().safeParse(row.sendAsEmail).success,
		);
}

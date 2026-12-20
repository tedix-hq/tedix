import { jsonSchema, tool } from "ai";
import type { InboundEmailPayload } from "./runtime-email-payload";

/** Bare address from `Name <a@b>` or `a@b`. */
export function emailReplyRecipient(from: string): string {
	const angle = /<([^<>]+)>\s*$/.exec(from);
	return (angle?.[1] ?? from).trim();
}

export function createEmailReplyTool(
	payload: Pick<InboundEmailPayload, "from" | "threadId" | "subject">,
	send: (text: string, subject: string | undefined) => Promise<void>,
) {
	let replied = false;
	const replyTool = tool({
		description:
			"Reply in-thread to the inbound email that triggered this turn. " +
			"Prefer this over `email_send` for in-thread replies.",
		inputSchema: jsonSchema<{ text?: unknown; subject?: unknown }>({
			type: "object",
			properties: {
				text: {
					type: "string",
					description: "Reply body (plain text).",
				},
				subject: {
					type: "string",
					description:
						"Optional reply subject. Defaults to `Re: <original subject>`.",
				},
			},
			required: ["text"],
			additionalProperties: false,
		}),
		execute: async (args) => {
			const text = typeof args.text === "string" ? args.text : "";
			if (!text.trim()) {
				throw new Error("reply_to_email: `text` is required");
			}
			const subject =
				typeof args.subject === "string" && args.subject.trim().length > 0
					? args.subject
					: undefined;
			await send(text, subject);
			replied = true;
			return {
				ok: true,
				to: payload.from,
				threadId: payload.threadId,
				subject: subject ?? `Re: ${payload.subject}`,
			};
		},
	});
	return {
		replyTool,
		get replied() {
			return replied;
		},
	};
}

// The turn protocol requires text even when the person sent only files.
export const ATTACHMENT_ONLY_TEXT = "[Files attached without a caption]";

export function chatCaption(message: {
	text: string;
	displayText?: string;
	attachments?: readonly unknown[];
}) {
	const text = message.displayText ?? message.text;
	return message.attachments?.length && text === ATTACHMENT_ONLY_TEXT
		? ""
		: text;
}

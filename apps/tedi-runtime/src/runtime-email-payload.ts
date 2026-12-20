export interface InboundEmailPayload {
	tediId: string;
	orgId: string;
	from: string;
	to: string;
	subject: string;
	textBody: string;
	htmlBody?: string;
	threadId: string;
	messageId: string;
	inReplyTo?: string;
	references?: string[];
	receivedAt?: string;
}

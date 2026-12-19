export function kernelConversationRowId(
	organizationId: string,
	conversationId: string,
): string {
	return `${organizationId}:${conversationId}`;
}

export function interactionEventShard(
	organizationId: string,
	requestId: string,
): string {
	return `events:${organizationId}:${requestId}`;
}

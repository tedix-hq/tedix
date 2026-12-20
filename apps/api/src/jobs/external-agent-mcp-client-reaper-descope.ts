/** Status and a bounded slice of the provider's answer; never request data. */
export function describeDescopeError(error: unknown): {
	status: number | null;
	detail: string;
} {
	const message = error instanceof Error ? error.message : String(error);
	const status = /\[(\d{3})\b/.exec(message)?.[1];
	return {
		status: status ? Number(status) : null,
		detail: message.slice(0, 500),
	};
}

const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The session a per-session external-agent client was issued to, or null. */
export function sessionOfClient(tags: readonly string[]): {
	organizationId: string;
	principalId: string;
	sessionId: string;
} | null {
	if (
		!tags.includes("external-agent") ||
		tags.some((tag) => tag.startsWith("tedi:"))
	)
		return null;
	const only = (prefix: string) => {
		const values = tags
			.filter((tag) => tag.startsWith(prefix))
			.map((tag) => tag.slice(prefix.length));
		return values.length === 1 && values[0] ? values[0] : null;
	};
	const organizationId = only("external-agent-org:");
	const principalId = only("external-agent-principal:");
	const sessionId = only("external-agent-session:");
	return organizationId && principalId && sessionId && UUID.test(sessionId)
		? { organizationId, principalId, sessionId }
		: null;
}

export function isDescopeNotFound(error: unknown): boolean {
	const { status, detail } = describeDescopeError(error);
	return status === 404 || /E113118|not[\s_-]?found/i.test(detail);
}

export type DecisionSourceRequest = {
	id?: string;
	targetId?: string | null;
	workItemId?: string | null;
	creatorType?: string;
	creatorId?: string;
	createdAt?: string;
	status: string;
	kind?: string;
	targetType: string | null;
	subject: string;
	prompt: string;
	metadata: Record<string, unknown>;
};

/** The Work version a lane permission card asks about, when the card is one. */
export function laneBlockerAsk(request: DecisionSourceRequest) {
	const blocker = request.metadata.laneBlocker;
	if (
		request.metadata.source !== "lane-dispatch-blocker" ||
		!request.workItemId ||
		!blocker ||
		typeof blocker !== "object" ||
		Array.isArray(blocker)
	)
		return null;
	const { workVersion, executor } = blocker as Record<string, unknown>;
	if (typeof workVersion !== "number" || !Number.isInteger(workVersion))
		return null;
	return {
		workItemId: request.workItemId,
		workVersion,
		executor: typeof executor === "string" ? executor : "",
	};
}

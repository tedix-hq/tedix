export type DecisionSourceRequest = {
	id?: string;
	targetId?: string | null;
	workItemId?: string | null;
	creatorType?: string;
	creatorId?: string;
	createdAt?: string;
	resolvedAt?: string | null;
	status: string;
	kind?: string;
	targetType: string | null;
	subject: string;
	prompt: string;
	metadata: Record<string, unknown>;
};

/** Why a question cannot be shown to its person, for the agent that asked it. */
const WITHDRAWAL_REASONS = {
	work_closed: "Its Work is completed or cancelled.",
	informational: "It reports a status and asks for no decision.",
	budget: "The budget it asks about has changed.",
	deck: "Its metadata.decisionDeck is malformed.",
	lane: "The task version or runner in its metadata.laneBlocker is no longer current.",
	outbound: "Its draft is no longer waiting for this person.",
	missing_sources:
		"It asks for a decision that cannot be undone, or one about data, money, messages or publishing, and has no metadata.decisionSources.",
	changed_sources:
		"A version in its metadata.decisionSources is malformed, missing or no longer current.",
} as const;
export type WithdrawalCause = keyof typeof WITHDRAWAL_REASONS;

const RECORD_SOURCES =
	"Read each source, then create a question with metadata.decisionSources: 1-10 versions you read, such as {kind:'work',id,version,commentCount}.";

export const refusedQuestionMessage = (cause: WithdrawalCause) =>
	`Question not created, because Tedix would withdraw it before the person could answer. ${WITHDRAWAL_REASONS[cause]} ${RECORD_SOURCES}`;

/** Both people and agents read this note, so the recipe for agents comes last. */
export const withdrawnQuestionNote = (
	/** Null for a captured session question, whose words stay off the Work. */
	subject: string | null,
	cause: WithdrawalCause,
) => {
	const reason =
		cause === "changed_sources"
			? "What it was about changed after it was asked."
			: WITHDRAWAL_REASONS[cause];
	const next =
		cause === "work_closed"
			? ""
			: ` If you still need an answer, ask again. For agents: ${RECORD_SOURCES}`;
	return `${subject === null ? "A question from an agent session was withdrawn." : `Question withdrawn: “${subject}”.`} ${reason} Nobody answered it, and no answer will come.${next}`;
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

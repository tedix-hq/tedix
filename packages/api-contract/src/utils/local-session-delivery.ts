/**
 * How Tedix hands an answer to a chat a person started in a local coding
 * agent. The supervisor acts on this and Tedix OS describes it, so a host
 * missing here reports its status but takes no answers from Tedix.
 */
export const LOCAL_SESSION_ANSWER_DELIVERY = {
	codex: "queue-or-resume",
	"claude-code": "resume-when-closed",
	devin: "resume",
	opencode: "resume",
} as const;

export type LocalSessionAnswerDelivery =
	(typeof LOCAL_SESSION_ANSWER_DELIVERY)[keyof typeof LOCAL_SESSION_ANSWER_DELIVERY];

export function localSessionAnswerDelivery(
	harness: string,
): LocalSessionAnswerDelivery | null {
	return Object.hasOwn(LOCAL_SESSION_ANSWER_DELIVERY, harness)
		? LOCAL_SESSION_ANSWER_DELIVERY[
				harness as keyof typeof LOCAL_SESSION_ANSWER_DELIVERY
			]
		: null;
}

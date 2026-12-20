import {
	AGENT_SELF,
	BENIGN,
	NEGATED_CLAUSE,
	RISK_CLASSES,
	USER_ASSIGNED,
} from "./reply-draft-risk-patterns";

export {
	PUSH,
	SELF_MODIFICATION,
	VALIDATION_PASSED,
} from "./reply-draft-risk-patterns";

/** The risk classes a text names. */
export function replyDraftRiskClasses(text: string): string[] {
	const clean = text.normalize("NFC").replace(BENIGN, " ");
	const sentences = clean.split(/[.!?;\n]+/);
	return RISK_CLASSES.filter(
		(risk) =>
			risk.any?.test(clean) ||
			sentences.some(
				(sentence) =>
					risk.verb?.test(sentence) && risk.object?.test(sentence) !== false,
			),
	).map((risk) => risk.id);
}

/**
 * What the agent asks the user to approve: its questions and closing lines,
 * which is where a bare "yes, go ahead" draft points. Negated clauses and
 * steps assigned to the human user are dropped; the draft is checked whole.
 */
export function agentAsk(agentMessage: string): string {
	const questions = agentMessage.match(/[^.!?\n]*\?/g) ?? [];
	return [...questions, agentMessage.slice(-400)]
		.join("\n")
		.normalize("NFC")
		.split(/(?<=[.!?\n])/)
		.filter(
			(sentence) => !USER_ASSIGNED.test(sentence) || AGENT_SELF.test(sentence),
		)
		.map((sentence) => sentence.replace(NEGATED_CLAUSE, " "))
		.join("");
}

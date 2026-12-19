import type {
	DeckGateRequirement,
	DeckLearnedRule,
	DeckPipelineConfig,
} from "../schemas/deck-pipeline";
import { DecisionEnvelopeSchema } from "../schemas/os-decision-deck";

type GateCard = {
	kind: string;
	subject: string;
	prompt: string;
	workItemId?: string | null;
	caseId?: string | null;
	metadata?: Record<string, unknown> | null;
};

function hasEvidence(card: GateCard) {
	const m = card.metadata ?? {};
	return (
		Boolean(card.workItemId || card.caseId) ||
		(Array.isArray(m.evidenceRefs) && m.evidenceRefs.length > 0) ||
		typeof m.sourceUrl === "string" ||
		typeof m.reportUrl === "string" ||
		m.decisionDeck !== undefined ||
		/https?:\/\/\S+|\/work\/items\/[0-9a-f-]{36}/i.test(card.prompt)
	);
}

/** S0: deterministic create-time rules. No model; protected asks always pass, flagged. */
export function evaluateDeckCreateGate(
	card: GateCard,
	config: DeckPipelineConfig["createGate"],
	options: { protected: boolean; ruleBounce?: DeckLearnedRule | null },
): {
	verdict: "pass" | "bounce" | "pass_protected";
	missing: DeckGateRequirement[];
	rule: string | null;
} {
	if (config.mode === "off")
		return { verdict: "pass", missing: [], rule: null };
	const m = card.metadata ?? {};
	const decision = DecisionEnvelopeSchema.safeParse(m.decisionDeck);
	const text = `${card.subject}\n${card.prompt}`;
	const checks: Record<DeckGateRequirement, () => boolean> = {
		ask: () =>
			decision.success ||
			["approval", "handoff"].includes(card.kind) ||
			m.schema === "tedix.outbound.v1" ||
			new RegExp(config.askPattern, "iu").test(text),
		recommendation: () =>
			(decision.success && decision.data.recommendation.trim().length > 0) ||
			(typeof m.recommendation === "string" &&
				m.recommendation.trim().length > 0) ||
			new RegExp(config.recommendationPattern, "iu").test(card.prompt),
		evidence: () => hasEvidence(card),
	};
	const missing = config.requirements.filter((key) => !checks[key]());
	const rule = options.ruleBounce?.id ?? null;
	if (!missing.length && !rule) return { verdict: "pass", missing, rule: null };
	return {
		verdict: options.protected ? "pass_protected" : "bounce",
		missing,
		rule,
	};
}

export function deckGateMessage(
	missing: readonly DeckGateRequirement[],
	rule: DeckLearnedRule | null | undefined,
) {
	const needs: Record<DeckGateRequirement, string> = {
		ask: "a clear ask (what the person must decide or do): state it as a question in subject, add the details in prompt and the choices in metadata.decisionDeck",
		recommendation:
			"your recommendation (metadata.decisionDeck.recommendation or metadata.recommendation)",
		evidence: "evidence (a Work Item, metadata.evidenceRefs or a source link)",
	};
	const parts = missing.map((key) => needs[key]);
	return [
		parts.length
			? `This card was returned to you: it needs ${parts.join("; ")}.`
			: "",
		rule
			? `The recipient's learned rule says: ${rule.sentence} Handle it yourself or mark it protected.`
			: "",
		"Protected asks (consent, money, credentials, sending, deletion, legal) always reach the person.",
	]
		.filter(Boolean)
		.join(" ");
}

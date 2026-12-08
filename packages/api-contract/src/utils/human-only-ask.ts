import routing from "../assets/blocker-attention.v1.json";
import {
	DEFAULT_DECK_ROUTING,
	DecisionEnvelopeSchema,
	type DeckRoutingPolicy,
} from "../schemas/os-decision-deck";
import { humanReservedActionClasses } from "./approval-policy";
import { credentialCard } from "./card-secrets";
import { DEFAULT_DECISION_AUTONOMY } from "./decision-autonomy";

/**
 * Why an ask must stay with its person: the human-reserved action classes and
 * owner-only topics its subject names. Empty means an agent may decide it.
 * Only the subject is read; the prompt carries the agent's own summary.
 */
export function humanOnlyAskReasons(
	subject: string,
	policy: DeckRoutingPolicy = DEFAULT_DECK_ROUTING,
): string[] {
	const classes =
		policy.criticalSubjectClasses ??
		DEFAULT_DECK_ROUTING.criticalSubjectClasses ??
		[];
	const patterns =
		policy.criticalSubjectPatterns ??
		DEFAULT_DECK_ROUTING.criticalSubjectPatterns ??
		[];
	return [
		...humanReservedActionClasses(subject).filter((id) => classes.includes(id)),
		...patterns
			.filter((pattern) => new RegExp(pattern, "i").test(subject))
			.map(() => "owner_only_topic"),
	];
}

export function needsHumanWorkAttention(input: {
	subject: string;
	prompt: string;
	metadata?: Record<string, unknown>;
}): boolean {
	const m = input.metadata ?? {};
	const text = `${input.subject}\n${input.prompt}`;
	const decision = DecisionEnvelopeSchema.safeParse(m.decisionDeck);
	const declaredClasses = [
		m.decisionClass,
		(m.internalAction as { classId?: unknown } | undefined)?.classId,
		(m.decisionDeck as { classId?: unknown } | undefined)?.classId,
	];
	return Boolean(
		humanReservedActionClasses(text).length ||
		humanOnlyAskReasons(text).length ||
		declaredClasses.some((id) =>
			new RegExp(DEFAULT_DECISION_AUTONOMY.reservedClassPattern, "i").test(
				String(id ?? ""),
			),
		) ||
		new RegExp(routing.humanChoicePattern, "i").test(text) ||
		new RegExp(routing.humanReservedPattern, "i").test(text) ||
		credentialCard(text, m) ||
		m.protected ||
		m.approvalOperation !== undefined ||
		m.nativeProviderApproval !== undefined ||
		m.localImport ||
		m.schema === "tedix.outbound.v1" ||
		["high", "critical"].includes(String(m.riskLevel)) ||
		(m.protectedEffects !== undefined &&
			(!Array.isArray(m.protectedEffects) || m.protectedEffects.length > 0)) ||
		(m.decisionDeck !== undefined &&
			(!decision.success ||
				decision.data.protectedEffects.length > 0 ||
				decision.data.tasteOrStrategy ||
				decision.data.options.some((option) => option.effect) ||
				["approval", "outbound"].includes(decision.data.kind))),
	);
}

/** A free-text blocker needs a positive signal before assigning investigation. */
export function isRoutineWorkQuestion(input: {
	subject: string;
	prompt: string;
	metadata?: Record<string, unknown>;
}): boolean {
	return (
		!needsHumanWorkAttention(input) &&
		(new RegExp(routing.routineSubjectPattern, "i").test(input.subject) ||
			new RegExp(routing.technicalQuestionPattern, "i").test(
				input.subject.trim(),
			) ||
			new RegExp(routing.technicalQuestionPattern, "i").test(
				input.prompt.trim(),
			))
	);
}

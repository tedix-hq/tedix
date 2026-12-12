import routing from "../assets/blocker-attention.v1.json";
import {
	DEFAULT_DECK_ROUTING,
	DecisionEnvelopeSchema,
	type DeckRoutingPolicy,
} from "../schemas/os-decision-deck";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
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

/**
 * The classes of ask that only the accountable person may settle. Everything
 * else goes to a named answerer (verification delegate, steward or tedi),
 * which answers from evidence or escalates; routing never answers an ask.
 */
export const OWNER_ONLY_ASK_CLASSES = [
	"approval",
	"sign_in_consent",
	"money",
	"outbound",
	"legal_people",
] as const;
export type OwnerOnlyAskClass = (typeof OWNER_ONLY_ASK_CLASSES)[number];

const reservedActionOwnerClass: Record<string, OwnerOnlyAskClass> = {
	legal: "legal_people",
	money: "money",
	external_message: "outbound",
	public_publish: "outbound",
	credentials: "sign_in_consent",
	access_control: "sign_in_consent",
	delete_data: "approval",
	production_settings: "approval",
};

const ownerOnlyPatterns = OWNER_ONLY_ASK_CLASSES.map(
	(id) => [id, new RegExp(routing.ownerOnlyPatterns[id], "i")] as const,
);

/** "Has X been sent?" is answered from Gmail, Work and evidence, not by the owner. */
export function isEvidenceCheckQuestion(subject: string): boolean {
	return new RegExp(routing.evidenceCheckPattern, "i").test(subject);
}

/**
 * The owner-only class an ask belongs to, or null when another answerer may
 * take it. Reads the ask's own words (the subject; a run blocker passes its
 * question) and its declared metadata, never the asking agent's summary.
 */
export function ownerOnlyAskClass(input: {
	subject: string;
	prompt?: string;
	metadata?: Record<string, unknown>;
}): OwnerOnlyAskClass | null {
	const m = input.metadata ?? {};
	const subject = input.subject.trim();
	const decision = DecisionEnvelopeSchema.safeParse(m.decisionDeck).data;
	if (
		m.approvalOperation !== undefined ||
		m.nativeProviderApproval !== undefined ||
		decision?.kind === "approval"
	)
		return "approval";
	if (m.schema === "tedix.outbound.v1" || decision?.kind === "outbound")
		return "outbound";
	if (credentialCard(`${subject}\n${input.prompt ?? ""}`, m))
		return "sign_in_consent";
	for (const id of [
		m.decisionClass,
		(m.internalAction as { classId?: unknown } | undefined)?.classId,
		decision?.classId,
	]) {
		const token = new RegExp(
			DEFAULT_DECISION_AUTONOMY.reservedClassPattern,
			"i",
		).exec(String(id ?? ""))?.[0];
		if (!token) continue;
		if (/money/i.test(token)) return "money";
		if (/publish|send|outbound/i.test(token)) return "outbound";
		if (/legal|roles?/i.test(token)) return "legal_people";
		if (/consent|credential|permission/i.test(token)) return "sign_in_consent";
		return "approval";
	}
	if (isEvidenceCheckQuestion(subject)) return null;
	if (new RegExp(routing.humanReservedPattern, "i").test(subject))
		return "legal_people";
	if (new RegExp(routing.humanChoicePattern, "i").test(subject))
		return "approval";
	if (
		DEFAULT_DECK_ROUTING.criticalQuestionPatterns.some((pattern) =>
			new RegExp(pattern, "i").test(subject),
		)
	)
		return "sign_in_consent";
	for (const [id, pattern] of ownerOnlyPatterns)
		if (pattern.test(subject)) return id;
	for (const id of humanReservedActionClasses(subject))
		if (reservedActionOwnerClass[id]) return reservedActionOwnerClass[id];
	if (!humanOnlyAskReasons(subject).length) return null;
	return /\bdrafts?\b/i.test(subject) ? "outbound" : "money";
}

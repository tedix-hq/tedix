import { DecisionCardPresentationSchema } from "../schemas/decision-card-presentation";
import type { DecisionLearningModel } from "../schemas/decision-learning";
import {
	classifyDeckCard,
	DecisionEnvelopeSchema,
	type DecisionEnvelope,
	type DeckRoutingPolicy,
} from "../schemas/os-decision-deck";
import { credentialCard } from "./card-secrets";
import { humanOnlyAskReasons } from "./human-only-ask";

export type DeckRoutingReceipt = { id: string } & ReturnType<
	typeof classifyDeckCard
>;

function readDecision(value: unknown) {
	return value == null
		? null
		: (DecisionEnvelopeSchema.safeParse(value).data ?? null);
}

/** The Deck kind of a work interaction, from its typed metadata. */
export function deckInteractionKind(
	requestKind: string,
	m: Record<string, unknown>,
	parsedDecision?: DecisionEnvelope | null,
) {
	const decision =
		parsedDecision !== undefined
			? parsedDecision
			: readDecision(m.decisionDeck);
	const connector =
		typeof m.approvalOperation === "string" &&
		!!m.approvalOperation.trim() &&
		typeof m.approvalTarget === "string" &&
		!!m.approvalTarget.trim();
	return connector
		? "approval"
		: (decision?.kind ??
				(m.schema === "tedix.outbound.v1"
					? "outbound"
					: requestKind === "handoff"
						? "proposal"
						: m.decisionCard
							? "decision"
							: "question"));
}

const PERSON_ASK_KINDS = new Set(["question", "input", "handoff"]);

/** Something of the owner's stopped working and stays broken until they act. */
const OWNER_NOTICES = new Set<unknown>([
	"tedix.skill-stopped.v1",
	"tedix.account-refused.v1",
	"tedix.member-departure.v1",
]);

/**
 * One request's routing inputs, shared by the projection and absence
 * explanations. A question, input or handoff asked of a person never routes to
 * the Feed: nothing settles a request there, so it would sit open and unseen.
 * `heldFrom` names the Feed reason it overrode; the sweep withdraws an ask the
 * person taught is not worth their time (`learned_feed`) instead of hiding it.
 */
export function interactionDeckRoute(
	r: {
		kind: string;
		subject: string;
		prompt: string;
		dueAt: string | null;
		/** Who is asked: `requestedFromType` on API rows, `targetType` on D1 rows. */
		requestedFromType?: string | null;
		targetType?: string | null;
		creatorType?: string | null;
		metadata: Record<string, unknown>;
	},
	model: DecisionLearningModel | undefined,
	routing: DeckRoutingPolicy | undefined,
	now: Date,
) {
	const m = r.metadata;
	const decision = readDecision(m.decisionDeck);
	const kind = deckInteractionKind(r.kind, m, decision);
	const presentation =
		m.cardPresentation == null
			? undefined
			: DecisionCardPresentationSchema.safeParse(m.cardPresentation).data;
	const classId = decision?.classId ?? String(m.decisionClass ?? r.kind);
	const learnedUsefulness = model?.config.enabled
		? model.weights.usefulness.find((w) => w.key === `class:${classId}`)
		: undefined;
	const route = classifyDeckCard(
		{
			kind,
			classId,
			learnedUsefulness,
			effectKnown:
				presentation &&
				"effectStatus" in presentation &&
				presentation.effectStatus === "unknown"
					? false
					: undefined,
			action: decision
				? undefined
				: String(m.approvalOperation ?? `${r.subject ?? ""}\n${r.prompt}`),
			// A credential ask stays protected whatever generated copy says, and
			// so does an envelope-less ask whose subject names an owner-only act.
			risk:
				credentialCard(`${r.subject ?? ""} ${r.prompt}`, m) ||
				(!decision &&
					kind !== "approval" &&
					humanOnlyAskReasons(r.subject ?? "", routing).length > 0)
					? "critical"
					: typeof m.riskLevel === "string"
						? m.riskLevel
						: undefined,
			protectedEffects:
				decision?.protectedEffects ??
				(kind === "outbound" ? ["message"] : m.localImport ? ["consent"] : []),
			tasteOrStrategy: decision?.tasteOrStrategy,
			needsPerson: true,
			dueAt: r.dueAt,
		},
		routing,
		now,
	);
	if (
		r.creatorType === "system" &&
		(m.source === "lane-failure-limit" || OWNER_NOTICES.has(m.schema)) &&
		(r.requestedFromType ?? r.targetType) === "user"
	)
		return {
			decision,
			kind,
			route: { ...route, destination: "deck" as const, reason: "person_ask" },
			heldFrom: null,
		};
	if (
		route.destination === "feed" &&
		(r.requestedFromType ?? r.targetType) === "user" &&
		(PERSON_ASK_KINDS.has(r.kind) ||
			(r.kind === "coordination" && Boolean(m.ownershipRoute)))
	)
		return {
			decision,
			kind,
			route: { ...route, destination: "deck" as const, reason: "person_ask" },
			heldFrom: route.reason,
		};
	return { decision, kind, route, heldFrom: null };
}

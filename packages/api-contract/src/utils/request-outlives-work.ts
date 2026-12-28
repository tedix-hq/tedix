import {
	DEFAULT_DECK_ROUTING,
	DecisionEnvelopeSchema,
	matchesDeckClass,
} from "../schemas/os-decision-deck";
import { credentialCard } from "./card-secrets";
import { humanReservedActionClasses } from "./delegation-autonomy-policy";
import { humanOnlyAskReasons, ownerOnlyAskClass } from "./human-only-ask";
import { isRecord } from "./is-record";

/** The subject of the request to an agent for what an independent Check lacks. */
export const checkPrerequisiteSubject =
	"Verify a prerequisite for an independent Check";

type OutlivingRequest = {
	kind: string;
	subject: string;
	prompt: string;
	creatorType: string;
	creatorId: string;
	metadata: Record<string, unknown>;
};

const criticalQuestionPatterns =
	DEFAULT_DECK_ROUTING.criticalQuestionPatterns.map(
		(pattern) => new RegExp(pattern, "i"),
	);

/** The request itself declares an effect or owner-only class, even malformed. */
export function declaresProtection(row: OutlivingRequest) {
	const m = row.metadata;
	const d = DecisionEnvelopeSchema.safeParse(m.decisionDeck);
	const classId = String(
		(m.decisionDeck as Record<string, unknown> | undefined)?.classId ?? "",
	);
	return (
		Boolean(m.protected) ||
		Boolean(m.secureAction) ||
		m.schema === "tedix.outbound.v1" ||
		m.approvalOperation !== undefined ||
		Boolean(m.localImport) ||
		["high", "critical"].includes(String(m.riskLevel)) ||
		(m.protectedEffects !== undefined &&
			(!Array.isArray(m.protectedEffects) || m.protectedEffects.length > 0)) ||
		(m.decisionDeck !== undefined &&
			(!d.success ||
				d.data.protectedEffects.length > 0 ||
				["approval", "outbound"].includes(d.data.kind))) ||
		matchesDeckClass(classId, DEFAULT_DECK_ROUTING.criticalClasses)
	);
}

/** Effects and owner-only topics remain human decisions, including malformed declarations. */
export function protectedExpiryRequest(row: OutlivingRequest) {
	const text = `${row.subject}\n${row.prompt}`;
	return (
		declaresProtection(row) ||
		criticalQuestionPatterns.some((pattern) => pattern.test(text)) ||
		humanReservedActionClasses(text).length > 0 ||
		humanOnlyAskReasons(row.subject).length > 0 ||
		credentialCard(text, row.metadata)
	);
}

/**
 * Whether a request on completed or cancelled Work still needs its answer:
 * money, legal, credentials or a production change is decided on its own
 * terms. A runner's blocker only asked how that Work could go on, so its
 * wording ("signed-in session", "publish receipt") does not keep it open;
 * only a question the gate sent to the owner is read for such a decision.
 */
export function outlivesClosedWork(row: OutlivingRequest) {
	if (declaresProtection(row)) return true;
	const m = row.metadata;
	if (
		row.creatorType === "system" &&
		row.creatorId === "tedix" &&
		m.source === "work-run-block"
	) {
		const answerer = isRecord(m.triage) ? m.triage.answerer : undefined;
		return (
			row.kind === "question" &&
			row.subject !== checkPrerequisiteSubject &&
			m.checkPrerequisite !== true &&
			answerer !== "delegate" &&
			answerer !== "steward" &&
			ownerOnlyAskClass({ subject: row.prompt }) !== null
		);
	}
	// Set by the server only after it found no owner-only class in the request.
	if (typeof m.leadQuestionOwner === "string") return false;
	return protectedExpiryRequest(row);
}

import type { DecisionCardPresentation } from "../schemas/decision-card-presentation";
import { DecisionEnvelopeSchema } from "../schemas/os-decision-deck";

type RequestSource = {
	kind: string;
	subject: string;
	metadata: Record<string, unknown>;
};

/** A proposed change in the text is not an executable option. */
export function replyOnly({ kind, metadata }: RequestSource) {
	if (kind !== "question" && kind !== "input" && kind !== "handoff")
		return false;
	if (
		metadata.laneNudge ||
		(kind === "input" && metadata.decisionCard) ||
		metadata.schema === "tedix.work-proposal.v1" ||
		metadata.localImport ||
		metadata.schema === "tedix.outbound.v1"
	)
		return false;
	if (
		kind !== "handoff" &&
		typeof metadata.approvalOperation === "string" &&
		metadata.approvalOperation.trim() &&
		typeof metadata.approvalTarget === "string" &&
		metadata.approvalTarget.trim()
	)
		return false;
	const decision = DecisionEnvelopeSchema.safeParse(metadata.decisionDeck).data;
	return !decision?.options.some((option) => option.effect);
}

export function replyEffect(request: RequestSource, unknown = false) {
	const recipient =
		request.kind === "handoff" || request.metadata.source === "work-run-block"
			? "the waiting task"
			: "the requester";
	return (
		"Your answer goes to " +
		recipient +
		"." +
		(unknown ? " What happens next is unknown." : "")
	);
}

/** Reapply on read so a saved draft cannot override the actual response path. */
export function decisionAnswerCopy(
	copy: Extract<DecisionCardPresentation, { version: 2 }>,
	request?: RequestSource,
) {
	const unknown = copy.effectStatus === "unknown";
	const reply = request && replyOnly(request);
	if (!reply && !unknown) return copy;
	const body = reply
		? replyEffect(request, unknown)
		: "What happens if you approve is unknown.";
	const recommendation = unknown
		? "Wait until the requester explains the next step."
		: "Review the request before you reply.";
	const { version, model, generatedAt, sourceFingerprint, effectStatus } = copy;
	const base = {
		version,
		model,
		generatedAt,
		sourceFingerprint,
		effectStatus,
		body,
		recommendation,
	};
	// A complete face already has a checked ask and opening. Replace the
	// consequence in its story too, so the model's effect cannot leak through.
	if (copy.context && copy.story && copy.whyMe) {
		const opening = /[.!?。！？]$/u.test(copy.context)
			? copy.context
			: `${copy.context}.`;
		return {
			...base,
			title: copy.title,
			context: copy.context,
			story: `${opening} ${body}`,
			whyMe: copy.whyMe,
		};
	}
	const subject = request?.subject
		.trim()
		.replace(/\s+/g, " ")
		.replace(/[.?!]+$/, "");
	return {
		...base,
		title:
			reply && subject && subject.length < 80
				? subject + "?"
				: reply
					? "How would you like to respond?"
					: copy.title,
		story: body,
	};
}

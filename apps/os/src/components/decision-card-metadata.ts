import { useContext } from "react";
import { CardFaceContext } from "@/components/deck-presentation-context";
import { ProposerContext } from "@/components/feed-deck-primitives";
import { decisionIdentifiers } from "@/components/decision-proposal-body";
import type { WorkDecisionCardProps } from "@/components/decision-card-types";
import {
	formatCardPresentationDates,
	osTimeZone,
	useOsFormattingPreferences,
} from "@/lib/format";
import { plainAskerName, plainDecisionText } from "@/lib/plain-decision-text";
import { questionHeading } from "@/lib/decision-question";
import { workDue } from "@/lib/work-detail";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import { withoutListPrefix } from "@tedix/api-contract/utils/decision-card-copy-validation";
import {
	renderCardDateText,
	renderDecisionCardDates,
} from "@tedix/api-contract/utils/decision-card-dates";
import { decideForMeMode } from "@tedix/api-contract/utils/decision-card-preferences";

export function useDecisionCardMetadata({
	kind,
	title,
	askedBy,
	actor,
	source,
	at,
	body = "",
	agentDetails,
	connectionSettings = false,
}: Pick<
	WorkDecisionCardProps,
	| "kind"
	| "title"
	| "askedBy"
	| "actor"
	| "source"
	| "at"
	| "body"
	| "agentDetails"
	| "connectionSettings"
>) {
	useOsFormattingPreferences();
	const faceState = useContext(CardFaceContext);
	const face = faceState?.presentation
		? formatCardPresentationDates(
				renderDecisionCardDates(
					faceState.presentation,
					faceState.dates,
					faceState.now,
					faceState.timeZone ?? osTimeZone(),
				),
			)
		: null;
	const proposer = useContext(ProposerContext);
	// Use the summary's ask when it exists, otherwise the original question. One
	// that names no subject is headed by its task and shown in full below it.
	const question = face
		? withoutListPrefix(face.title)
		: renderCardDateText(title);
	const heading = face
		? question
		: questionHeading(question, proposer.workItemTitle, agentDetails ?? body);
	const originalQuestion =
		heading === question || (agentDetails ?? body).includes(question)
			? undefined
			: question;
	// In its own words a question needs its task beside it to be understood.
	const sameText = (left: string, right: string) =>
		left.replace(/\W+$/, "").toLowerCase() ===
		right.replace(/\W+$/, "").toLowerCase();
	const task =
		!face &&
		faceState &&
		proposer.workItemTitle &&
		!sameText(heading, proposer.workItemTitle)
			? { id: proposer.workItemId, title: proposer.workItemTitle }
			: undefined;
	const asker = plainAskerName(askedBy);
	// "Your tedi" reads "your tedi" inside a sentence.
	const askerInText = /^Your\b/.test(asker) ? `y${asker.slice(1)}` : asker;
	const cardType = faceState?.cardType ?? kind;
	const cardPreferences = faceState?.preferences;
	const compact = cardPreferences?.density === "compact";
	const decideMode = decideForMeMode(cardPreferences, cardType);
	// The Deck's progress line already states the due date.
	const dueAt = faceState?.dueInHeader ? undefined : faceState?.dates?.[0];
	const due = dueAt ? workDue(dueAt, faceState?.now) : "";
	const stakes = face && "stakes" in face ? face.stakes : undefined;
	const whyNow =
		face && "context" in face && (face.story || face.context)
			? plainDecisionText(face.story ?? face.context ?? "")
			: "";
	const secureConnection =
		connectionSettings || credentialCard(`${title} ${body}`);
	const identifiers = decisionIdentifiers(
		`${title} ${body} ${agentDetails ?? ""}`,
	);
	const askedAt = at ?? proposer.source?.capturedAt;
	const submittingActor = actor ?? proposer.actor;
	const contributionSource = source ?? proposer.source;

	return {
		faceState,
		face,
		heading,
		originalQuestion,
		task,
		asker,
		askerInText,
		compact,
		decideMode,
		due,
		stakes,
		whyNow,
		secureConnection,
		identifiers,
		askedAt,
		submittingActor,
		contributionSource,
	};
}

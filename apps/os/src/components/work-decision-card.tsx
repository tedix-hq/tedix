import { useContext } from "react";
import {
	DeckCurationContext,
	DeckFooterContext,
	DeckNoticeContext,
} from "@/components/deck-presentation-context";
import { DecisionCardLayout } from "@/components/decision-card-layout";
import { useDecisionCardMetadata } from "@/components/decision-card-metadata";
import type { WorkDecisionCardProps } from "@/components/decision-card-types";
import { DecisionRailContext } from "@/components/decision-context-rail";
import { DecisionLearningContext } from "@/components/decision-learning-context";
import { useDecisionCardActions } from "@/components/use-decision-card-actions";

/** Shared review surface. Callers own authorization, persistence and provider effects. */
export function WorkDecisionCard(props: WorkDecisionCardProps) {
	const metadata = useDecisionCardMetadata(props);
	const deckFooter = useContext(DeckFooterContext);
	const deckCuration = useContext(DeckCurationContext);
	const deckNotice = useContext(DeckNoticeContext);
	const rail = useContext(DecisionRailContext);
	const learnedWhy = useContext(DecisionLearningContext);
	const { controls, motion, gestures, onClickCapture } = useDecisionCardActions(
		props,
		metadata,
		rail,
	);
	return (
		<DecisionCardLayout
			heading={metadata.heading}
			pageTitle={props.pageTitle}
			askerActor={props.askerActor ?? props.actor}
			askedAt={metadata.askedAt}
			motion={motion}
			gestures={gestures}
			onClickCapture={onClickCapture}
			card={{
				kind: props.kind,
				title: props.title,
				askedBy: props.askedBy,
				agentDetails: props.agentDetails,
				citedSources: props.citedSources,
				content: props.content,
				faceContent: props.faceContent,
				editContent: props.editContent,
				why: props.why,
				deckNotice,
				deckFooter,
				deckCuration,
				rail,
				learnedWhy,
				...metadata,
				...controls,
			}}
		/>
	);
}

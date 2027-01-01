import { useContext } from "react";
import { RecommendationAnswerSchema } from "@tedix/api-contract/schemas/os-recommendation-review";
import type { WorkInteractionResponseSchema } from "@tedix/api-contract/schemas/work-interactions";
import type * as z from "zod";
import {
	connectionAccessLabels,
	offeredChoices,
	taskHandoffLabels,
} from "@/components/decision-card-choices";
import { connectionAccessDecision } from "@/lib/interaction-card-kind";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { decisionOutcome } from "@/lib/decision-outcome";
import { coveredForName } from "@/lib/request-cover";
import { absoluteTime } from "@/lib/time";
import { resolveWorkActor, workActorReference } from "@/lib/work-actor";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";

export function DecisionCardOutcome({
	request,
	state,
	response,
}: {
	request: Parameters<typeof connectionAccessDecision>[0];
	state: string;
	response?: z.infer<typeof WorkInteractionResponseSchema>;
}) {
	const directory = useContext(WorkActorDirectoryContext);
	const outcome = decisionOutcome(request, state, response);
	if (!outcome) return null;
	if (!response || state !== "resolved")
		return (
			<div role="status" data-decision-outcome>
				<p>
					{state === "resolved" &&
					offeredChoices.parse(request.metadata).externalAction
						? "Request closed"
						: outcome.line}
				</p>
				{outcome.note && <p className="text-kumo-subtle">{outcome.note}</p>}
			</div>
		);

	const copy = OS_COPY.decisionDeck.outcome;
	const actor = resolveWorkActor(
		workActorReference(
			response.respondedByType,
			response.respondedById,
			null,
			response.respondedBySessionId,
		),
		copy.unknownResponder,
		directory,
	);
	const option = offeredChoices
		.parse(request.metadata)
		.decisionCard?.options.find(
			(choice) =>
				choice.id === response.metadata.cardAction &&
				choice.body === response.body,
		);
	// A handoff saves only "Yes." or "No."; name the button that was pressed.
	const pressed =
		request.kind === "handoff" && /^(Yes|No)\.$/.test(response.body)
			? (connectionAccessDecision(request)
					? connectionAccessLabels
					: taskHandoffLabels
				)[response.body === "Yes." ? "start" : "never"]
			: undefined;
	const recommendationAnswer =
		request.metadata?.recommendationWorkspaceId !== undefined
			? RecommendationAnswerSchema.safeParse(response.metadata.cardAction).data
			: undefined;
	const coveredFor = coveredForName(response.metadata);
	return (
		<div role="status" data-decision-outcome className="grid min-w-0 gap-1">
			<p>
				<strong>
					{recommendationAnswer
						? recommendationAnswer === "yes"
							? "Yes"
							: "No"
						: outcome.label}
				</strong>
			</p>
			{option && option.label !== response.body && <p>{option.label}</p>}
			<p className="whitespace-pre-wrap break-words">
				{pressed ?? response.body}
			</p>
			<p className="type-tedix-caption text-kumo-subtle">
				{coveredFor
					? germanCopy(
							`${actor.label} answered for ${coveredFor}`,
							`${actor.label} hat für ${coveredFor} geantwortet`,
						)
					: copy.answeredBy(actor.label)}{" "}
				·{" "}
				<time dateTime={response.respondedAt}>
					{absoluteTime(response.respondedAt)}
				</time>
			</p>
		</div>
	);
}

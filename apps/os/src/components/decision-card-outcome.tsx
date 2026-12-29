import { useContext } from "react";
import type { WorkInteractionResponseSchema } from "@tedix/api-contract/schemas/work-interactions";
import type * as z from "zod";
import { offeredChoices } from "@/components/decision-card-choices";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { decisionOutcome } from "@/lib/decision-outcome";
import { absoluteTime } from "@/lib/time";
import { resolveWorkActor, workActorReference } from "@/lib/work-actor";
import { OS_COPY } from "@/shared/os-copy";

export function DecisionCardOutcome({
	request,
	state,
	response,
}: {
	request: { metadata: Record<string, unknown> };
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
	return (
		<div role="status" data-decision-outcome className="grid min-w-0 gap-1">
			<p>
				<strong>{outcome.label}</strong>
			</p>
			{option && option.label !== response.body && <p>{option.label}</p>}
			<p className="whitespace-pre-wrap break-words">{response.body}</p>
			<p className="type-tedix-caption text-kumo-subtle">
				{copy.answeredBy(actor.label)} ·{" "}
				<time dateTime={response.respondedAt}>
					{absoluteTime(response.respondedAt)}
				</time>
			</p>
		</div>
	);
}

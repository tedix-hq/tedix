import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import type { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { renderDecisionCardDates } from "@tedix/api-contract/utils/decision-card-dates";
import type { offeredChoices } from "@/components/decision-card-choices";
import type { decisionCaptureSummary } from "@/lib/work-interaction-display";
import type * as z from "zod";

type InteractionRequest = z.infer<
	typeof WorkInteractionInboxRowSchema
>["request"];

export function decisionCardPresentation(
	request: InteractionRequest,
	sourceCopy: boolean,
) {
	const storedPresentation = sourceCopy
		? undefined
		: DecisionCardPresentationSchema.safeParse(
				request.metadata?.cardPresentation,
			).data;
	const presentation = storedPresentation
		? renderDecisionCardDates(
				storedPresentation,
				[request.dueAt, request.expiresAt].filter((date): date is string =>
					Boolean(date),
				),
			)
		: undefined;
	return presentation;
}

export function decisionCardAsker(
	request: InteractionRequest,
	capture: ReturnType<typeof decisionCaptureSummary>,
	runner: string | undefined,
	askedBy: string | undefined,
) {
	return (
		runner ??
		(capture?.source?.includes("Codex")
			? "Codex"
			: capture?.source?.includes("Claude Code")
				? "Claude Code"
				: undefined) ??
		(typeof request.metadata?.originChatId === "string" &&
		request.metadata?.agentHarness === "codex"
			? "Codex"
			: undefined) ??
		(typeof request.metadata?.originChatTitle === "string"
			? request.metadata.originChatTitle
			: (askedBy ??
				(request.creatorType === "system"
					? "System"
					: request.creatorType === "tedi"
						? "Your tedi"
						: "Your agent")))
	);
}

export function decisionNextAction(
	request: InteractionRequest,
	choices: z.infer<typeof offeredChoices>,
	loginRecovery: boolean,
) {
	const reminder = choices.laneNudge;
	const recoveryLink = new URL("tedix://reconnect");
	if (loginRecovery) {
		for (const key of ["workspace", "machine"] as const) {
			const value = request.metadata[key];
			if (typeof value === "string" && value.length <= 256)
				recoveryLink.searchParams.set(key, value);
		}
	}
	const nextAction = reminder
		? {
				label: "Open original request",
				url: `/work/interactions/${reminder.requestId}`,
			}
		: loginRecovery
			? { label: "Sign in again in Tedix", url: recoveryLink.href }
			: choices.externalAction;
	return nextAction;
}

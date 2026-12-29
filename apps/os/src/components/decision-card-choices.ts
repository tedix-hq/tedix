import * as z from "zod";
import { decisionText } from "@/shared/os-copy-decisions";
import type { DecisionCardAction } from "@/components/decision-card-types";
import type { decisionEnvelope } from "@/lib/decision-deck";
import type { InteractionReplyDraft } from "@/components/work-interaction-draft";

export const laneHandoffSchema = z.object({
	nextClick: z.string().optional(),
});
const offeredChoicesSchema = z.object({
	laneNudge: z.object({ requestId: z.uuid() }).optional().catch(undefined),
	laneHandoff: laneHandoffSchema.optional().catch(undefined),
	followThrough: z
		.object({ laneHandoff: laneHandoffSchema.optional() })
		.optional()
		.catch(undefined),
	suggestedAnswers: z
		.array(z.string().trim().min(1).max(300))
		.max(8)
		.optional()
		.catch(undefined),
	decisionCard: z
		.object({
			kind: z.literal("decision").optional(),
			recommendedOptionId: z.string().optional(),
			options: z
				.array(
					z.object({
						id: z.string().min(1).max(100),
						label: z.string().min(1).max(300),
						body: z.string().max(4000).optional(),
					}),
				)
				.min(2)
				.max(4)
				.refine(
					(options) =>
						new Set(options.map((option) => option.id)).size === options.length,
					"Decision option IDs must be unique",
				),
		})
		.optional()
		.catch(undefined),
	externalAction: z
		.object({
			label: z.string().min(1).max(120),
			url: z.url().refine((value) => {
				const url = new URL(value);
				return url.protocol === "https:" && !url.username && !url.password;
			}),
		})
		.optional()
		.catch(undefined),
});
export const offeredChoices = offeredChoicesSchema.catch({});

export const connectionAccessLabels = {
	start: "Approve access",
	never: "Decline access",
};
export const taskHandoffLabels = {
	start: "Take over",
	never: "Leave with current owner",
};

export const taskHandoffActions: readonly DecisionCardAction[] = [
	{
		id: "start",
		label: taskHandoffLabels.start,
		intent: "approve",
		description:
			"You agree to finish the task; Tedix sends your yes without changing the task's assignee.",
		acts: true,
	},
	{
		id: "never",
		label: taskHandoffLabels.never,
		intent: "reject",
		description:
			"The task stays with its current owner, and the requester gets your decline.",
	},
	{
		id: "not-now",
		label: "Decide later",
		description:
			"The task stays with its current owner; refresh Needs you to answer later, with no scheduled reminder.",
	},
];

export function manualStep(metadata: unknown) {
	const choices = offeredChoices.parse(metadata ?? {});
	return Boolean(
		choices.laneNudge ||
		choices.laneHandoff ||
		choices.followThrough?.laneHandoff,
	);
}

export function decisionCardActions({
	approval,
	lane,
	proposal,
	replyHandoff,
	explainDecline,
	choices,
	draft,
	decision,
}: {
	approval: unknown;
	lane: boolean;
	proposal: boolean;
	replyHandoff?: boolean;
	explainDecline: boolean;
	choices: z.infer<typeof offeredChoices>;
	draft: InteractionReplyDraft | null;
	decision: ReturnType<typeof decisionEnvelope>;
}) {
	const actions: DecisionCardAction[] = approval
		? [
				{ id: "approve", label: decisionText("Approve"), intent: "approve" },
				{ id: "reject", label: "No / Not needed", intent: "reject" },
				{
					id: "delegate",
					label: decisionText("Decide for me"),
					intent: "delegate",
					disabled: true,
				},
			]
		: lane
			? [
					{ id: "done", label: decisionText("Done"), intent: "approve" },
					{
						id: "snooze",
						label: decisionText("Snooze 1 day"),
						intent: "reject",
					},
				]
			: proposal
				? [
						{
							id: "start",
							label: replyHandoff ? "Send yes" : decisionText("Yes, start"),
							intent: "approve",
						},
						{ id: "not-now", label: decisionText("Not now"), intent: "reject" },
						{
							id: "never",
							label: replyHandoff ? "Send no" : decisionText("Never"),
							intent: "reject",
						},
					]
				: choices.decisionCard
					? choices.decisionCard.options.map((option) => ({
							id: option.id,
							label: option.label,
							description: option.body,
							recommended:
								option.id === choices.decisionCard?.recommendedOptionId,
						}))
					: [
							{
								id: "answer",
								label:
									draft?.delivery === "auto"
										? decisionText("Override")
										: decisionText("Answer"),
								intent: "approve",
							},
						];
	if (!approval && !lane && !proposal && !choices.decisionCard) {
		const description = explainDecline
			? decisionText("Closes this request and records that you declined.")
			: undefined;
		const decline = decision?.options.find(
			(option) => option.intent === "reject",
		);
		const existing =
			decline && actions.find((action) => action.id === decline.id);
		if (existing) {
			existing.intent = "reject";
			existing.label = "No / Not needed";
			existing.description = description;
		} else {
			let id = "not-needed";
			while (actions.some((action) => action.id === id)) id += "-no";
			actions.push({
				id,
				label: "No / Not needed",
				intent: "reject",
				description,
			});
		}
	}
	return actions;
}

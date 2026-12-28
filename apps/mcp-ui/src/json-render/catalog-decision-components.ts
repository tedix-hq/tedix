import * as z from "zod";

export const decisionComponents = {
	DecisionCard: {
		props: z.object({
			ask: z.string(),
			context: z.string().nullable().optional(),
			confidence: z.number().min(0).max(1).nullable().optional(),
			ifYes: z.string().nullable(),
			why: z.string().nullable(),
			stakes: z.string().nullable(),
			kind: z.string().nullable(),
			status: z.string().nullable(),
			askLabel: z.string().nullable().optional(),
			overdue: z.boolean().nullable().optional(),
			draftedNotSent: z.boolean().nullable().optional(),
		}),
		slots: ["default"],
		description:
			"Generic decision content: what the card asks (Send, Decide, Approve draft, Answer, Consent) with Overdue and Drafted, not sent badges, then ASK, IF YES, WHY and optional STAKES. Children supply provenance, preview, inputs and spec-declared actions. Status disables actions while saving or saved.",
	},
	SwipeStack: {
		props: z.object({ label: z.string().nullable() }),
		slots: ["default"],
		description:
			"One card at a time; native touch swipe and arrow-key navigation. Repeat children from a state array. Browsing never decides a card.",
	},
	DecisionDetails: {
		props: z.object({ label: z.string().optional() }),
		slots: ["default"],
		description:
			"Technical source, options and full drafts behind an accessible disclosure.",
	},
	ProvenanceBadge: {
		props: z.object({
			label: z.string().nullable(),
			evidenceUrl: z.string().nullable(),
		}),
		description:
			"Source actor attribution and safe evidence link; attribution is not authority.",
	},
	DeadlineChip: {
		props: z.object({ value: z.string().nullable() }),
		description: "Source deadline, omitted when absent.",
	},
	DraftPreview: {
		props: z.object({
			body: z.string().nullable(),
			recipient: z.string().nullable(),
			subject: z.string().nullable(),
		}),
		description:
			"Full draft text with optional recipient and subject; never executes embedded HTML.",
	},
	OptionList: {
		props: z.object({
			items: z
				.array(
					z.object({
						id: z.string(),
						label: z.string(),
						consequence: z.string().nullable(),
					}),
				)
				.nullable(),
		}),
		description:
			"Read-only option descriptions. Actions must be declared separately with ActionButton.",
	},

	ActionButton: {
		props: z.object({
			label: z.string().describe("Button label"),
			tone: z
				.enum([
					"default",
					"primary",
					"success",
					"warning",
					"destructive",
					"ghost",
				])
				.nullable()
				.describe("Visual tone"),
			disabled: z.boolean().nullable().describe("Disable the button"),
			fullWidth: z.boolean().nullable().describe("Stretch to container width"),
		}),
		description:
			"Standalone button whose behavior is its on.press action (open_external, follow_up, call_tool, ...). Presentation only; side effects stay in registered actions.",
	},
};

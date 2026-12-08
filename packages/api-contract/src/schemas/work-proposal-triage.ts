import * as z from "zod";
import { type WorkItemDisposition, WorkItemKindSchema } from "./work-items";

export const WorkProposalTriageSettingsSchema = z.strictObject({
	enabled: z.boolean(),
	confidence: z.number().min(0.5).max(1),
	autoStartRisks: z.array(z.enum(["low", "medium"])).max(2),
	workKinds: z.array(WorkItemKindSchema).max(WorkItemKindSchema.options.length),
	duplicateSimilarity: z.number().min(0.8).max(1),
	recentlyLandedDays: z.number().int().min(1).max(90),
	digestMinutes: z.number().int().min(2).max(1440),
	maxCostUsd: z.number().min(0).max(100_000).nullable(),
	maxTokens: z.number().int().min(0).max(100_000_000).nullable(),
});
export const WorkProposalTriageOverrideSchema =
	WorkProposalTriageSettingsSchema.partial();
export type WorkProposalTriageSettings = z.infer<
	typeof WorkProposalTriageSettingsSchema
>;

export const DEFAULT_WORK_PROPOSAL_TRIAGE_SETTINGS: WorkProposalTriageSettings =
	{
		enabled: true,
		confidence: 0.9,
		autoStartRisks: ["low", "medium"],
		workKinds: WorkItemKindSchema.options,
		duplicateSimilarity: 0.95,
		recentlyLandedDays: 30,
		digestMinutes: 10,
		maxCostUsd: null,
		maxTokens: null,
	};

export const WorkProposalVerdictSchema = z.strictObject({
	id: z.uuid(),
	decision: z.enum(["accept", "decline", "duplicate", "hold"]),
	checks: z.array(z.string()),
	score: z.number().min(0).max(1).nullable(),
	reason: z.string(),
	recommendation: z.string(),
	decider: z.enum(["checks", "Clef", "Jev"]),
	duplicateOfWorkItemId: z.string().optional(),
	digestAfter: z.string().optional(),
});
export type WorkProposalVerdict = z.infer<typeof WorkProposalVerdictSchema>;

/** Events that decide a proposal, whoever records them. */
export const WORK_PROPOSAL_DECISION_EVENT_TYPES = [
	"work.accepted",
	"work.cancelled",
	"work.proposal_held",
	"work.proposal_reversed",
] as const;

/** Disposition each automatic decision leaves; accepted Work may since have completed. */
const VERDICT_DISPOSITIONS: Record<
	WorkProposalVerdict["decision"],
	readonly WorkItemDisposition[]
> = {
	accept: ["accepted", "completed"],
	decline: ["cancelled"],
	duplicate: ["cancelled"],
	hold: ["proposed"],
};

type ProposalDecisionEvent = {
	eventType: string;
	actorType: string;
	actorId: string;
	payload: Record<string, unknown> | null;
};

/**
 * The proposal verdict to show for Work, oldest-first events in, and whether the
 * owner may still reverse it. Only Tedix's own newest decision is reversible: an
 * owner reversal or a person's later accept or cancel supersedes it.
 */
export function workProposalVerdictState<E extends ProposalDecisionEvent>(
	events: readonly E[],
	disposition: WorkItemDisposition,
) {
	const decisions = events.filter((event) =>
		(WORK_PROPOSAL_DECISION_EVENT_TYPES as readonly string[]).includes(
			event.eventType,
		),
	);
	const automatic = (event: E) =>
		event.actorType === "system" &&
		event.actorId === "tedix" &&
		event.eventType !== "work.proposal_reversed"
			? WorkProposalVerdictSchema.safeParse(event.payload?.proposalVerdict).data
			: undefined;
	const shown = decisions
		.filter(
			(event) =>
				event.eventType === "work.proposal_reversed" || automatic(event),
		)
		.at(-1);
	if (!shown) return undefined;
	const verdict = automatic(shown);
	const status = !verdict
		? ("reversed" as const)
		: decisions.at(-1) === shown
			? ("current" as const)
			: ("superseded" as const);
	return {
		event: shown,
		status,
		verdict,
		reversible:
			status === "current" &&
			!!verdict &&
			VERDICT_DISPOSITIONS[verdict.decision].includes(disposition),
	};
}

/** The proposal author's explicit acceptance criterion. */
export function proposalDoneWhen(
	description: string | null,
): string | undefined {
	const done =
		/^#{2,6} Done when[^\S\n]*\r?\n([\s\S]*?)(?=\r?\n#{1,6} |(?![\s\S]))/im
			.exec(description ?? "")?.[1]
			?.trim();
	return done && done.length <= 2000 ? done : undefined;
}

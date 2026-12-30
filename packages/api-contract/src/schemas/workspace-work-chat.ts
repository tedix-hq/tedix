import { z } from "zod";
import { SERVING_REVISION_SURFACES } from "./work-run-block";
import { WorkAttemptOutcomeSchema } from "@tedix/api-contract/schemas/work-attempts";

export const ConversationWorkStatusSchema = z.object({
	workItemId: z.string(),
	attemptId: z.string().nullable(),
	state: z.enum([
		"proposed",
		"queued",
		"preparing",
		"running",
		"blocked",
		"terminal",
	]),
	outcome: WorkAttemptOutcomeSchema.nullable(),
	progress: z.string().nullable(),
	progressAt: z.iso.datetime().nullable(),
	observedAt: z.iso.datetime(),
	reason: z
		.enum([
			"runner_paused",
			"disk_hold",
			"capacity_hold",
			"memory_hold",
			"budget_hold",
			"runner_hold",
			"work_hold",
			"waiting_on_user",
			"lease_expired",
			"lease_unknown",
			"delivery_failed",
		])
		.nullable(),
	explanation: z.string(),
	nextAction: z.string(),
	retryAt: z.iso
		.datetime()
		.optional()
		.describe("About when the task can start, when the wait has a known end."),
	delivery: z.enum(["pending", "delivered", "failed"]).nullable(),
	availableSlots: z.number().int().nonnegative().nullable(),
});

export type ConversationWorkStatus = z.infer<
	typeof ConversationWorkStatusSchema
>;

/** Resolved destination and executor shown before filing a chat task. */
export interface StagedWorkDestination {
	project: string;
	assignee: string | null;
	needsAcceptance: boolean;
}

export interface ConversationWorkLink {
	organizationId: string;
	workspaceId: string;
	conversationId: string;
	workItemId: string;
	commentWatch?: { id: string; expiresAt: string };
}

const WorkCommentWatchItemId = z.string().regex(/^[a-zA-Z0-9-]{1,64}$/);
export const WatchWorkCommentSchema = z.strictObject({
	workItemId: WorkCommentWatchItemId,
	exactText: z.string().trim().min(1).max(2_000),
	expiresInHours: z.number().int().min(1).max(168).default(24),
});
export const CancelWorkCommentWatchSchema = z.strictObject({
	workItemId: WorkCommentWatchItemId,
	watchId: z.uuid(),
});
export type WorkCommentWatchReceipt = {
	watchId: string;
	workItemId: string;
	expiresAt: string;
};

export const FollowWorkSchema = z.strictObject({
	workItemId: WorkCommentWatchItemId,
	expiresInHours: z.number().int().min(1).max(720).default(168),
});
export const UnfollowWorkSchema = z.strictObject({
	workItemId: WorkCommentWatchItemId,
});

/** A page of this app a notice points to, named by what the person does there. */
export interface WorkNoticeLink {
	label: string;
	href: string;
}

/**
 * What a notice about Work says: plain words, links beside the Work Item's own,
 * and release or test facts that chat keeps in a closed section.
 */
export interface WorkNotice {
	text: string;
	links?: WorkNoticeLink[];
	details?: string[];
}

export type FollowWorkReceipt = { workItemId: string; url: string } & (
	| { status: "following"; expiresAt: string; now: string }
	/** Nothing is left to wait for: `update` is the one update. */
	| {
			status: "finished" | "cancelled" | "needs_you";
			update: string;
			links?: WorkNoticeLink[];
	  }
);

export interface ConversationWorkCard {
	workItemId: string;
	title: string;
	disposition: string;
	attempt: { id: string; state: string; outcome: string | null } | null;
	landed: boolean;
	deployment?: "deployed" | "failed" | "not_deployed";
	check: string | null;
	waiting: { prompt: string | null } | null;
	/** Optional on events stored before the status projection was introduced. */
	status?: ConversationWorkStatus;
	/**
	 * What the notice posted as this turn would say now. Set only once the Work
	 * has moved on from what that notice says; the notice itself stays as posted.
	 */
	notice?: WorkNotice & { turnId: string };
}

export const TrackWorkDraftSchema = z.object({
	title: z.string().trim().min(1).max(240),
	brief: z.string().trim().min(1).max(8_000),
	doneWhen: z.string().trim().min(1).max(2_000),
	projectId: z.uuid().optional(),
});

export type TrackWorkDraft = z.infer<typeof TrackWorkDraftSchema>;

export const StartWorkspaceRunSchema = z.strictObject({
	title: z.string().trim().min(1).max(500),
	brief: z.string().trim().min(1).max(10_000),
	doneWhen: z.string().trim().min(1).max(2_000),
	executor: z.enum(["codex", "claude-code", "any-local"]),
	shipAndVerify: z.enum(SERVING_REVISION_SURFACES).optional(),
	changesCode: z.boolean().optional(),
	requiresRepository: z.boolean().optional(),
	projectId: z.uuid().optional(),
});

export type StartWorkspaceRun = z.infer<typeof StartWorkspaceRunSchema>;

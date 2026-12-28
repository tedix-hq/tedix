import type { ActivityFeedItem } from "../schemas/os-activity-feed";
import type { OsUserPreferences } from "../schemas/user-settings";

export interface FeedCopy {
	actors: Record<string, string>;
	workEvents: Record<string, string>;
	outcomes: Record<string, string>;
	workUpdated: string;
	/** Known outcome codes in people's words, for older stored text. */
	codes: Record<string, string>;
	partlyDone: (title: string) => string;
	delegationOutcomes: Record<string, string>;
	didntFinish: string;
	workExplanation: string;
	resultExplanation: string;
	correctionExplanation: string;
}
export const DEFAULT_FEED_COPY: FeedCopy = {
	actors: {
		user: "Person",
		tedi: "Tedi",
		external_agent: "Project team",
		codex: "Codex",
		cursor: "Cursor",
		antigravity: "Antigravity",
		devin: "Devin",
		"claude-code": "Claude",
		system: "Tedix",
	},
	workEvents: {
		"work.created": "was proposed",
		"work.accepted": "was accepted",
		"work.completed": "was completed",
		"work.cancelled": "was cancelled",
		"work.specification_updated": "was updated",
		"attempt.started": "started",
		"attempt.expired": "needs a fresh attempt",
		"attempt.failed": "needs another look",
	},
	outcomes: {
		succeeded: "the work finished",
		landed_unverified: "change saved, not checked yet",
		waiting_on_user: "waiting on a person",
		failed: "needs another look",
		expired: "paused before finishing",
		cancelled: "was stopped",
	},
	workUpdated: "was updated",
	codes: {
		partial_result: "partly done",
		reported_partial: "partly done",
		needs_follow_up: "needs follow-up",
		delegation_failed: "didn't finish",
		stopped_without_output: "stopped before producing anything",
		completed_without_proof: "finished without proof",
		dispatch_timeout: "didn't start in time",
		dispatch_never_landed: "never started",
		delegation_cancelled: "was cancelled",
		context_ceiling: "ran out of room",
		step_ceiling: "ran out of steps",
		budget_exhausted: "ran out of budget",
		provider_error: "hit a model error",
		early_stop: "stopped early",
	},
	partlyDone: (title) => `Finished part of “${title}”.`,
	didntFinish: "Didn't finish",
	delegationOutcomes: {
		completed: "finished",
		failed: "didn't finish",
		canceled: "stopped",
	},
	workExplanation: "Recorded in the linked Work history.",
	resultExplanation: "The linked attempt records this outcome.",
	correctionExplanation:
		"Your correction is recorded for reflection into personal lessons.",
};

export type FeedPreferences = NonNullable<OsUserPreferences["activityFeed"]>;
export const EMPTY_FEED_PREFERENCES: FeedPreferences = {
	projectIds: [],
	mutedClasses: [],
	preferredClasses: [],
	lastSeenAt: null,
};

export function safeSource(source: string): boolean {
	return (
		/^\/(?!\/)[^\\\s]*$/.test(source) || /^https?:\/\/[^\s]+$/.test(source)
	);
}

export function feedLearningInput(
	item: ActivityFeedItem,
	reaction: "more" | "mute" | "comment" | "why" | "work" | "ignore",
	text: string,
	clientEventId: string,
) {
	return {
		clientEventId,
		eventKind:
			reaction === "ignore"
				? ("ignored" as const)
				: reaction === "comment"
					? ("edited" as const)
					: reaction === "why"
						? ("answered" as const)
						: reaction === "more" || reaction === "work"
							? ("accepted" as const)
							: ("rejected" as const),
		scope: { kind: "personal" as const },
		surface: "activity_feed",
		issueKey: `feed:${item.classId}`,
		targetType: "feed_item",
		targetId: item.id,
		metadata: {
			reaction,
			classId: item.classId,
			proposerTediId: item.tediId,
			source: item.source,
			projectId: item.projectId,
			workItemId: item.workItemId,
			...(reaction === "comment"
				? {
						answer: text,
						question: { tail: item.sentence },
						draft: { body: item.sentence },
						scope: { repo: "general", harness: "os", topic: item.classId },
					}
				: {}),
		},
	};
}

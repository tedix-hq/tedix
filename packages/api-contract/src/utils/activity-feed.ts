import type { DecisionLearningModel } from "../schemas/decision-learning";
import type {
	ActivityFeedConfig,
	ActivityFeedItem,
} from "../schemas/os-activity-feed";
import type { OsUserPreferences } from "../schemas/user-settings";
import { scoreLearning } from "./decision-learning";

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
		landed_unverified: "landed, not verified",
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

/** Explainable personal rank, recomputed as time passes; recency only breaks ties. */
export function rankFeed(
	items: ActivityFeedItem[],
	config: ActivityFeedConfig,
	prefs: FeedPreferences,
	now: Date,
	model?: DecisionLearningModel,
) {
	const allowed = new Set(config.projects.map((p) => p.id));
	const seen = new Set<string>();
	return items
		.filter((item) => {
			if (!safeSource(item.source) || !item.sentence || seen.has(item.id))
				return false;
			seen.add(item.id);
			if (
				item.projectId &&
				((config.scope !== "organization" && !allowed.has(item.projectId)) ||
					(prefs.projectIds.length > 0 &&
						!prefs.projectIds.includes(item.projectId)))
			)
				return false;
			return (
				!prefs.mutedClasses.includes(item.classId) ||
				item.needsAction ||
				item.importance === "critical"
			);
		})
		.map((item) => {
			const deadline =
				item.dueAt && !item.done
					? Math.max(
							0,
							Math.min(
								2,
								1 - (Date.parse(item.dueAt) - now.getTime()) / 86_400_000,
							),
						)
					: 0;
			const unseen = !prefs.lastSeenAt || item.at > prefs.lastSeenAt;
			const importance = { low: 0, normal: 1, high: 2, critical: 3 }[
				item.importance
			];
			const score =
				importance * config.weights.importance +
				Number(item.needsAction) * config.weights.action +
				deadline * config.weights.deadline +
				Number(unseen) * config.weights.unseen +
				Number(prefs.preferredClasses.includes(item.classId)) *
					config.weights.preference;
			const learned = model
				? scoreLearning(
						{
							id: item.id,
							classId: item.classId,
							text: item.sentence,
							projectId: item.projectId,
							tediId: item.tediId,
							source: item.source,
							dueAt: item.done ? null : item.dueAt,
							protected: item.needsAction || item.importance === "critical",
							lessons: item.decision?.lessons.map((l) => ({
								...l,
								classId: item.classId,
								text: item.sentence,
							})),
						},
						model,
						now,
					)
				: null;
			const why = learned?.factors
				.map((f) => `${f.reason} [${f.evidenceIds.join(", ")}]`)
				.join("; ");
			return {
				...item,
				explanation: [
					item.explanation,
					why,
					learned?.lessonIds.length
						? `Lessons: ${learned.lessonIds.join(", ")}`
						: "",
				]
					.filter(Boolean)
					.join("\n"),
				score: score + (learned?.score ?? 0),
				unseen,
				deadline: deadline > 0,
			};
		})
		.sort(
			(a, b) =>
				b.score - a.score ||
				b.at.localeCompare(a.at) ||
				b.id.localeCompare(a.id),
		);
}

export function quietNow(config: ActivityFeedConfig, hour: number) {
	const q = config.quietHours;
	return (
		!!q &&
		(q.start < q.end
			? hour >= q.start && hour < q.end
			: hour >= q.start || hour < q.end)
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

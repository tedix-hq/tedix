import type { DecisionLearningModel } from "@tedix/api-contract/schemas/decision-learning";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import type {
	ActivityFeedConfig,
	ActivityFeedItem,
} from "@tedix/api-contract/schemas/os-activity-feed";
import {
	EMPTY_FEED_PREFERENCES,
	type FeedPreferences,
} from "@tedix/api-contract/utils/activity-feed";
import { timelineItems } from "@tedix/api-contract/utils/feed-story";
import {
	focusSelection,
	rankFocusFeed,
} from "@tedix/api-contract/utils/focus-feed";

/** Use the same ranking and budget selection as the browser, without logging impressions. */
export function rankForYou(input: {
	items: readonly ActivityFeedItem[];
	projectId?: string;
	config: ActivityFeedConfig;
	preferences?: FeedPreferences | null;
	now: Date;
	model?: DecisionLearningModel;
	history: readonly LearningInteractionEvent[];
}) {
	const { items, projectId, config, now, model, history } = input;
	const prefs = input.preferences ?? EMPTY_FEED_PREFERENCES;
	const all = items.filter(
		(item) => !projectId || item.projectId === projectId,
	);
	const rankable = all.filter(
		(item) =>
			item.kind !== "work" ||
			item.classId !== "work:work.completed" ||
			!item.done ||
			!all.some(
				(receipt) =>
					receipt.kind === "result" &&
					receipt.done &&
					receipt.workItemId === item.workItemId,
			),
	);
	const ranked = rankFocusFeed(rankable, config, prefs, now, model, history);
	const selection = focusSelection(
		ranked,
		history,
		now,
		model,
		!!config.today,
		prefs,
	);
	const outcomes = new Set(timelineItems(ranked).map((item) => item.id));
	const shown = [
		...selection.needs,
		...selection.updates.filter((item) => outcomes.has(item.id)),
	];
	const shownIds = new Set(shown.map((item) => item.id));
	return {
		shown,
		heldCount: ranked.filter((item) => !shownIds.has(item.id)).length,
		used: selection.used,
		day: selection.day,
	};
}

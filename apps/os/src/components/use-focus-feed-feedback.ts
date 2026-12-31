import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ActivityFeedItem } from "@tedix/api-contract/schemas/os-activity-feed";
import type { DecisionLearningModel } from "@tedix/api-contract/schemas/decision-learning";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import {
	EMPTY_FEED_PREFERENCES,
	feedLearningInput,
	type FeedPreferences,
} from "@tedix/api-contract/utils/activity-feed";
import {
	focusSelection,
	focusSignalInput,
	type FocusItem,
	type FocusSignal,
} from "@tedix/api-contract/utils/focus-feed";
import { sendKeys } from "@/lib/send-key";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { OS_COPY } from "@/shared/os-copy";
import type { ActivityFeedFilter } from "./focus-feed-filters";

export function useFocusFeedFeedback({
	filter,
	overview,
	timeline,
	loading,
	failed,
	more,
	budgetReady,
	selection,
	ranked,
	held,
	selectedIds,
	events,
	now,
	model,
	hasToday,
	onEvent,
}: {
	filter: ActivityFeedFilter;
	overview: boolean;
	timeline: boolean;
	loading: boolean;
	failed: boolean;
	more: boolean;
	budgetReady: boolean;
	selection: ReturnType<typeof focusSelection>;
	ranked: FocusItem[];
	held: FocusItem[];
	selectedIds: Set<string>;
	events: LearningInteractionEvent[];
	now: Date;
	model: DecisionLearningModel | undefined;
	hasToday: boolean;
	onEvent: (event: LearningInteractionEvent) => void;
}) {
	const cache = useQueryClient();
	const [status, setStatus] = useState("");
	const [busy, setBusy] = useState(false);
	const [sends] = useState(sendKeys);
	const [session] = useState(() => ({
		id: crypto.randomUUID(),
		openedAt: Date.now(),
	}));
	const counters = useRef(new Set<string>());
	async function saveFeed(change: (prefs: FeedPreferences) => FeedPreferences) {
		for (let attempt = 0; attempt < 3; attempt++) {
			const fresh = await osApi.userSettings.getPreferences({});
			try {
				const saved = await osApi.userSettings.updatePreferences({
					expectedRevision: fresh.revision,
					expectedScope: fresh.scope,
					preferences: {
						...fresh.preferences,
						activityFeed: change(
							fresh.preferences.activityFeed ?? EMPTY_FEED_PREFERENCES,
						),
					},
				});
				cache.setQueryData(userPreferencesQueryOptions().queryKey, saved);
				return;
			} catch (error) {
				if (
					attempt === 2 ||
					!(
						error &&
						typeof error === "object" &&
						"code" in error &&
						error.code === "CONFLICT"
					)
				)
					throw error;
			}
		}
		throw new Error("Feed preferences changed");
	}
	const budgetSignature = selection.selected.map((i) => i.id).join("|");
	useEffect(() => {
		if (overview || loading || failed || budgetReady || timeline) return;
		let active = true;
		void saveFeed((p) => {
			const chosen = focusSelection(ranked, events, now, model, hasToday, p);
			return {
				...p,
				budgetDay: chosen.day,
				shownIds: [
					...new Set([
						...(p.budgetDay === chosen.day ? (p.shownIds ?? []) : []),
						...chosen.selected
							.filter((i) => i.importance !== "critical")
							.map((i) => i.id),
					]),
				],
			};
		}).catch(() => {
			if (active) setStatus(OS_COPY.feed.timeline.preferencesFailed);
		});
		return () => {
			active = false;
		};
	}, [
		overview,
		loading,
		failed,
		budgetReady,
		budgetSignature,
		timeline,
		selection.day,
	]);
	const signal = useCallback(
		async (
			item: ActivityFeedItem,
			reaction: FocusSignal,
			extra: Record<string, string | number | boolean | null> = {},
			/** Recorded by the page, not chosen by the person: never claim a choice failed. */
			observed = false,
		) => {
			const impressionKey = `impression:${item.id}`;
			if (reaction === "impression" && counters.current.has(impressionKey))
				return true;
			if (reaction === "impression") counters.current.add(impressionKey);
			try {
				if (["pin", "hide", "not_important"].includes(reaction))
					await saveFeed((p) => ({
						...p,
						mutedClasses:
							reaction === "pin"
								? p.mutedClasses.filter((id) => id !== item.classId)
								: p.mutedClasses,
						hiddenIds: [
							...new Set(
								reaction === "pin"
									? (p.hiddenIds ?? []).filter((id) => id !== item.id)
									: [...(p.hiddenIds ?? []), item.id],
							),
						],
						pinnedIds: [
							...new Set(
								reaction === "pin"
									? [...(p.pinnedIds ?? []), item.id]
									: (p.pinnedIds ?? []).filter((id) => id !== item.id),
							),
						],
					}));
				const result = await osApi.learningFeedback.recordInteraction(
					focusSignalInput(item, reaction, {
						sessionId: session.id,
						openedAt: session.openedAt,
						feedView: timeline ? "everything" : "for_you",
						...(filter !== "all" ? { feedFilter: filter } : {}),
						...extra,
					}),
				);
				if (result.event) onEvent(result.event);
				if (
					["pin", "hide", "not_important", "tell_me_earlier"].includes(reaction)
				) {
					setStatus(OS_COPY.feed.timeline.saved);
					void cache.invalidateQueries({
						queryKey: osQuery.learningFeedback.model.key(),
					});
				}
				return true;
			} catch {
				if (reaction === "impression") counters.current.delete(impressionKey);
				if (!observed) setStatus(OS_COPY.feed.timeline.saveFailed);
				return false;
			}
		},
		[session, cache, timeline, filter, onEvent],
	);
	const candidates = held.map((i) => ({
		id: i.id,
		score: i.score,
		factors: i.factors,
		source: i.source,
		at: i.at,
		actor: i.actor,
		projectId: i.projectId,
		classId: i.classId,
		sentence: i.sentence,
		needsAction: i.needsAction,
		attachment: i.attachment ?? null,
		because: i.because ?? null,
		reason: i.done ? "batched" : "ranked_lower",
	}));
	const counterfactual = JSON.stringify(candidates);
	const inventory = JSON.stringify({
		selected: [...selectedIds],
		held: held.map((i) => i.id),
		policy: model?.config.focusFeed,
	});
	useEffect(() => {
		if (
			overview ||
			timeline ||
			loading ||
			failed ||
			!budgetReady ||
			!held.length
		)
			return;
		const key = `held:${inventory}`;
		if (counters.current.has(key)) return;
		counters.current.add(key);

		void Promise.all(
			Array.from({ length: Math.ceil(candidates.length / 25) }, (_, batch) =>
				osApi.learningFeedback.recordInteraction({
					clientEventId: crypto.randomUUID(),
					scope: { kind: "personal" },
					surface: "focus_feed_counterfactual",
					eventKind: "delivered",
					targetType: "feed_ranking",
					targetId: session.id,
					metadata: {
						sessionId: session.id,
						policyVersion: 1,
						modelAsOf: model?.asOf ?? null,
						policy: model?.config.focusFeed ?? null,
						selected: [...selectedIds],
						batch,
						candidates: candidates.slice(batch * 25, (batch + 1) * 25),
						candidateCount: candidates.length,
						candidateSetComplete: !more,
						evidenceSource: "browser_report",
					},
				}),
			),
		).catch(() => {
			counters.current.delete(key);
		});
	}, [
		overview,
		timeline,
		loading,
		failed,
		counterfactual,
		inventory,
		session,
		model,
		more,
	]);
	async function react(
		item: ActivityFeedItem,
		reaction: "more" | "mute" | "comment" | "why" | "ignore" | "ask",
		text = "",
	) {
		if (reaction === "ask") {
			if (!item.workItemId || !item.autonomyFeedback) return false;
			try {
				await osApi.workItems.recordDelegationAutonomyFeedback({
					id: item.workItemId,
					eventId: item.autonomyFeedback.eventId,
				});
				setStatus(OS_COPY.feed.timeline.lessonSaved);
				return true;
			} catch {
				setStatus(OS_COPY.feed.timeline.correctionFailed);
				return false;
			}
		}
		if (reaction !== "comment")
			return signal(
				item,
				reaction === "more"
					? "pin"
					: reaction === "mute"
						? "not_important"
						: reaction === "why"
							? "expand_receipt"
							: "ignored_twice",
			);
		try {
			await osApi.learningFeedback.recordInteraction(
				feedLearningInput(item, reaction, text, crypto.randomUUID()),
			);
			setStatus(OS_COPY.feed.timeline.correctionSaved);
			return true;
		} catch {
			setStatus(OS_COPY.feed.timeline.correctionFailed);
			return false;
		}
	}
	async function work(item: ActivityFeedItem) {
		if (!item.projectId) return;
		setBusy(true);
		try {
			await osApi.workItems.create(
				sends.keyed({
					title: item.sentence.slice(0, 500),
					description: `${item.sentence}\n\nSource: ${item.source}`,
					projectId: item.projectId,
					workKind: "other" as const,
				}),
			);
			sends.saved();
			setStatus(OS_COPY.feed.timeline.workCreated);
			void cache.invalidateQueries({ queryKey: osQuery.workItems.key() });
		} catch {
			setStatus(OS_COPY.feed.timeline.workFailed);
		} finally {
			setBusy(false);
		}
	}

	return { status, busy, session, signal, react, work };
}

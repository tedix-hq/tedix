import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import type { DeckRoutingPolicy } from "@tedix/api-contract/schemas/os-decision-deck";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import {
	factoryLearningClass,
	isOpen,
	reviewQueue,
	routeFactoryCard,
} from "@tedix/api-contract/utils/card-review";
import type { ReviewCard } from "@tedix/api-contract/utils/card-review-sheet";
import { scoreLearning } from "@tedix/api-contract/utils/decision-learning";
import { osQuery } from "@/lib/os-query-options";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { useCardSchedule } from "@/lib/use-card-schedule";
import {
	readSnoozes,
	SNOOZE_STORAGE_KEY,
	writeSnoozes,
} from "./card-review-state";

/**
 * Which cards wait for review and in what order: the channel filter, this
 * session's skips, the viewer's stored snoozes, Deck routing and the learned
 * ranking.
 */
export function useCardReviewQueue({
	cards,
	sources,
	quiet,
	inDeck,
	focusCardKey,
	routing,
}: {
	cards: ReviewCard[];
	sources: CardReviewSource[];
	/** Cards delivered as quiet updates rather than decisions. */
	quiet: (card: ReviewCard) => boolean;
	inDeck: boolean;
	focusCardKey?: string;
	routing?: DeckRoutingPolicy;
}) {
	const learningModel = useQuery(
		osQuery.learningFeedback.model.queryOptions({ input: {} }),
	);
	const profile = useQuery(userProfileQueryOptions());
	const snoozeKey = profile.data?.id
		? `${SNOOZE_STORAGE_KEY}:${location.host}:${profile.data.id}`
		: null;
	const channels = useMemo(
		() => [...new Set(cards.map((card) => card.channel))],
		[cards],
	);
	const [channel, setChannel] = useState<string | null>(null);
	const activeChannel =
		channel !== null && channels.includes(channel) ? channel : null;
	const [skipped, setSkipped] = useState<string[]>([]);
	const [storedSnoozes, setStoredSnoozes] = useState<{
		key: string | null;
		value: Record<string, string>;
	}>(() => ({ key: snoozeKey, value: readSnoozes(snoozeKey) }));
	const snoozes =
		storedSnoozes.key === snoozeKey
			? storedSnoozes.value
			: readSnoozes(snoozeKey);
	/** Keep new snoozes for this view and the viewer's later visits. */
	const saveSnoozes = useCallback(
		(value: Record<string, string>) => {
			setStoredSnoozes({ key: snoozeKey, value });
			writeSnoozes(snoozeKey, value);
		},
		[snoozeKey],
	);
	const { now, timeZone } = useCardSchedule();
	const queue = (() => {
		const reviewable = cards.filter((card) => !quiet(card));
		const pending = reviewQueue(
			inDeck
				? reviewable.filter(
						(card) =>
							card.key === focusCardKey ||
							routeFactoryCard(card, routing, now, learningModel.data)
								.destination === "deck",
					)
				: reviewable,
			{
				channel: activeChannel,
				snoozes,
				skipped,
				now,
				timeZone,
			},
		);
		const model = learningModel.data;
		if (!model?.config.enabled) return pending;
		const score = (card: ReviewCard) =>
			scoreLearning(
				{
					id: card.key,
					classId: factoryLearningClass(
						sources[card.sourceIndex]?.label ?? "",
						card.type,
					),
					source: "decision_deck",
					channel: card.channel,
				},
				model,
				now,
			).score;
		return pending.sort((a, b) => score(b) - score(a));
	})();
	const inChannel = cards.filter(
		(card) => activeChannel === null || card.channel === activeChannel,
	);
	const snoozed = (card: ReviewCard) =>
		Boolean(snoozes[card.key] && snoozes[card.key]! > now.toISOString());
	// Open cards this view leaves out: other channels, or routed away from the Deck.
	const hiddenOpen = cards.filter(
		(card) =>
			isOpen(card) &&
			!quiet(card) &&
			!snoozed(card) &&
			!queue.some((row) => row.key === card.key),
	).length;

	return {
		channels,
		activeChannel,
		setChannel,
		setSkipped,
		snoozes,
		saveSnoozes,
		snoozed,
		now,
		timeZone,
		queue,
		inChannel,
		decidedCount: inChannel.filter((card) => !isOpen(card)).length,
		hiddenOpen,
	};
}

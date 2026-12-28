import { DeckCurationStateSchema } from "@tedix/api-contract/schemas/deck-curation";
import type { DecisionContext } from "@tedix/api-contract/schemas/decision-graph";
import type { DeckRankExample } from "@tedix/api-contract/schemas/deck-curator";
import type {
	DeckPipelineConfig,
	DeckPipelineMetrics,
	DeckSweepReceipt,
} from "@tedix/api-contract/schemas/deck-pipeline";
import {
	nextHidingClasses,
	planDeckSweep,
} from "@tedix/api-contract/utils/deck-pipeline";
import type { DbClient } from "@tedix/db/client";
import { getDecisionLearningConfig } from "@tedix/db/queries/decision-learning-config";
import {
	getDeckSweepReceipt,
	listCardStatuses,
	listDeckSweepRecipients,
	listDeckSourceStates,
	listRecipientCards,
	recordDeckSweepReceipt,
	setDeckHidingClasses,
} from "@tedix/db/queries/work-items/deck-sweep";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { deckQualificationGraph } from "../services/deck-qualification-graph";
import {
	buildSweepCards,
	deckCardCount,
	type CardRow,
} from "./deck-sweep-cards";
import { applyRetirement } from "./deck-sweep-retirement";

const WEEK_MS = 7 * 86_400_000;

function localClock(now: Date, timeZone: string) {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(now);
	const get = (type: string) =>
		parts.find((part) => part.type === type)?.value ?? "00";
	return {
		date: `${get("year")}-${get("month")}-${get("day")}`,
		minutes: Number(get("hour")) * 60 + Number(get("minute")),
	};
}

/** S2 for one organization: bounded, index-backed reads, then retirements. */
export async function sweepOrganizationDeck(
	db: DbClient,
	orgId: string,
	now: Date,
	env?: CloudflareEnv,
) {
	const learning = await getDecisionLearningConfig(db, orgId);
	const config: DeckPipelineConfig = learning.deckPipeline;
	const mode = config.sweep.mode;
	const previous = await getDeckSweepReceipt(db, orgId);
	const receipt: DeckSweepReceipt = {
		at: now.toISOString(),
		mode,
		recipients: 0,
		retired: 0,
		merged: 0,
		proposed: 0,
		ranked: 0,
		rankNotes: {},
		hidden: 0,
		wouldRetire: 0,
		errors: 0,
		removed: [],
		metrics: [],
	};
	if (mode === "off") return receipt;
	const statuses = await listCardStatuses(
		db,
		orgId,
		(previous?.removed ?? []).map((entry) => entry.id),
	);
	const members = await listDeckSweepRecipients(
		db,
		orgId,
		config.sweep.maxRecipients,
	);
	const clock = localClock(now, learning.timezone);
	let budget = config.sweep.maxRetirementsPerRun;
	let hidingClasses = config.hidingClasses;
	let rankBudget = config.secondKey.maxPerRun;
	for (const { recipientIds } of members) {
		// Every ID of one member learns from the same labels: read them at most once.
		let recipientExamples: Promise<DeckRankExample[]> | undefined;
		for (const recipientId of recipientIds) {
			const open = await listRecipientCards(db, {
				orgId,
				recipientId,
				status: "open",
				limit: config.sweep.maxCardsPerRecipient,
			});
			if (!open.length) continue;
			receipt.recipients += 1;
			const graph = config.qualification.enabled
				? await deckQualificationGraph(db, orgId, open)
				: new Map<string, DecisionContext>();
			const dispositions = await listDeckSourceStates(
				db,
				orgId,
				open.flatMap((row) => [
					...(row.workItemId ? [row.workItemId] : []),
					...(graph.get(row.id)?.chain ?? [])
						.filter((step) => step.node.kind === "work_item")
						.map((step) => step.node.id),
				]),
				now,
			);
			const resolved = await listRecipientCards(db, {
				orgId,
				recipientId,
				status: "resolved",
				limit: 100,
			});
			const cancelled = await listRecipientCards(db, {
				orgId,
				recipientId,
				status: "cancelled",
				limit: 100,
			});
			// A request past its own expiry is already off the Deck (effective state "expired").
			const live = open.filter(
				(row) => !(row.expiresAt && row.expiresAt <= now.toISOString()),
			);
			const cards = await buildSweepCards(db, {
				orgId,
				recipientId,
				rows: live,
				graph,
				dispositions,
				now,
				qualification: config.qualification,
				timeZone: learning.timezone,
			});
			const plan = planDeckSweep({
				cards,
				now,
				config: { ...config.sweep, maxRetirementsPerRun: budget },
				rules: config.rules.filter((rule) => rule.recipientId === recipientId),
				qualification: config.qualification,
				timeZone: learning.timezone,
			});
			receipt.proposed += plan.proposals.length;
			let retiredHere = 0;
			for (const action of plan.actions) {
				if (mode === "shadow") {
					receipt.wouldRetire += 1;
					continue;
				}
				try {
					if (await applyRetirement(db, orgId, action)) {
						retiredHere += 1;
						if (action.cause === "duplicate") receipt.merged += 1;
						else receipt.retired += 1;
						receipt.removed.push({
							id: action.cardId,
							recipientId,
							protected:
								cards.find((card) => card.id === action.cardId)?.protected ??
								false,
						});
					}
				} catch (error) {
					receipt.errors += 1;
					console.warn("deck sweep retirement skipped", {
						orgId,
						cardId: action.cardId,
						exception: safeExceptionTopology(error),
					});
				}
			}
			budget = Math.max(0, budget - retiredHere);
			const retiredIds = new Set(receipt.removed.map((entry) => entry.id));
			const remaining = cards.filter(
				(card) => !retiredIds.has(card.id) && card.actionable !== false,
			);
			// Earned hiding: per (ask kind x source) class, measured on shadow labels.
			const shadowOf = (row: CardRow) =>
				DeckCurationStateSchema.safeParse(row.metadata.curation).data?.shadow;
			const swipes = [
				...resolved.flatMap((row) => {
					const shadow = shadowOf(row);
					return shadow
						? [
								{
									classKey: shadow.classKey,
									valuable: true,
									wouldHide: shadow.wouldHide,
								},
							]
						: [];
				}),
				...cancelled.flatMap((row) => {
					const state = DeckCurationStateSchema.safeParse(
						row.metadata.curation,
					).data;
					return state?.notUseful && state.shadow
						? [
								{
									classKey: state.shadow.classKey,
									valuable: false,
									wouldHide: state.shadow.wouldHide,
								},
							]
						: [];
				}),
			];
			const hideStatuses = await listCardStatuses(
				db,
				orgId,
				hidingClasses
					.filter((entry) => entry.recipientId === recipientId)
					.flatMap((entry) => entry.recentHides),
			);
			const nextClasses = nextHidingClasses({
				recipientId,
				classes: hidingClasses,
				swipes,
				undone: new Set(
					[...hideStatuses].flatMap(([id, state]) =>
						state === "open" ? [id] : [],
					),
				),
				config: config.earnedHiding,
				now,
			});
			for (const card of remaining) {
				const shadow = DeckCurationStateSchema.safeParse(card.metadata.curation)
					.data?.shadow;
				const entry = nextClasses.find(
					(item) =>
						item.recipientId === recipientId &&
						item.classKey === shadow?.classKey &&
						item.state === "hiding",
				);
				if (
					!shadow?.wouldHide ||
					!entry ||
					card.protected ||
					mode !== "enforce"
				)
					continue;
				try {
					if (
						await applyRetirement(db, orgId, {
							cardId: card.id,
							reason: "no_longer_relevant",
							cause: "rule",
							note: "Hidden: the ranker and its second key both judged it not worth your minute, and this kind of card has earned hiding. Undo puts it back.",
							evidenceRefs: [`deck-hiding:${entry.classKey}`],
						})
					) {
						receipt.hidden += 1;
						retiredHere += 1;
						entry.recentHides = [...entry.recentHides, card.id].slice(-50);
						receipt.removed.push({
							id: card.id,
							recipientId,
							protected: false,
						});
					}
				} catch (error) {
					receipt.errors += 1;
					console.warn("deck sweep hiding skipped", {
						orgId,
						cardId: card.id,
						exception: safeExceptionTopology(error),
					});
				}
			}
			hidingClasses = nextClasses;
			if (env && rankBudget > 0 && mode === "enforce") {
				const { listRecipientExamples, shadowRankDeck } =
					await import("./deck-shadow-rank");
				const supplied = learning.deckCurators
					.filter((grant) => grant.enabled && grant.recipientId === recipientId)
					.flatMap((grant) => grant.examples);
				const ranked = await shadowRankDeck({
					db,
					env,
					orgId,
					learning,
					cards: remaining.filter(
						(card) => !receipt.removed.some((r) => r.id === card.id),
					),
					recipientExamples: () =>
						(recipientExamples ??= listRecipientExamples(
							db,
							orgId,
							recipientIds,
						)),
					supplied,
					now,
					limit: rankBudget,
					timeZone: learning.timezone,
				});
				receipt.ranked += ranked.ranked;
				const {
					ranked: _ranked,
					ruleOrder: _ruleOrder,
					modelOrder: _modelOrder,
					...notes
				} = ranked;
				for (const [key, value] of Object.entries(notes))
					if (value)
						receipt.rankNotes[key] = (receipt.rankNotes[key] ?? 0) + value;
				rankBudget -= ranked.reserved;
			}
			const weekAgo = now.getTime() - WEEK_MS;
			const notUseful = cancelled.filter(
				(row) =>
					Date.parse(row.cancelledAt ?? "") >= weekAgo &&
					DeckCurationStateSchema.safeParse(row.metadata.curation).data
						?.notUseful,
			).length;
			const removedBefore = (previous?.removed ?? []).filter(
				(entry) => entry.recipientId === recipientId,
			);
			const undone = removedBefore.filter(
				(entry) => statuses.get(entry.id) === "open",
			);
			const prior = previous?.metrics.find(
				(entry) => entry.recipientId === recipientId,
			);
			const liveCards = deckCardCount(
				live.filter(
					(row) => !receipt.removed.some((entry) => entry.id === row.id),
				),
				{ orgId, recipientId },
				now,
				learning.timezone,
			);
			const metrics: DeckPipelineMetrics = {
				recipientId,
				liveCards,
				morning:
					clock.minutes >= 8 * 60 + 30 &&
					clock.minutes < 10 * 60 &&
					prior?.morning?.date !== clock.date
						? { date: clock.date, liveCards }
						: (prior?.morning ?? null),
				notUseful,
				settled:
					resolved.filter((row) => Date.parse(row.resolvedAt ?? "") >= weekAgo)
						.length + notUseful,
				wrongRemovals: (prior?.wrongRemovals ?? 0) + undone.length,
				wrongProtectedRemovals:
					(prior?.wrongProtectedRemovals ?? 0) +
					undone.filter((entry) => entry.protected).length,
				removals: (prior?.removals ?? 0) + retiredHere,
			};
			receipt.metrics.push(metrics);
			// Keep watching recent removals that were not undone yet.
			receipt.removed.push(
				...removedBefore.filter(
					(entry) => statuses.get(entry.id) === "cancelled",
				),
			);
		}
	}
	if (JSON.stringify(hidingClasses) !== JSON.stringify(config.hidingClasses))
		await setDeckHidingClasses(db, orgId, hidingClasses);
	receipt.removed = receipt.removed.slice(-200);
	receipt.metrics = receipt.metrics.slice(0, 50);
	await recordDeckSweepReceipt(db, orgId, receipt);
	return receipt;
}

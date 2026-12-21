import { call } from "@orpc/server";
import type { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { scoredCards } from "@tedix/api-contract/utils/card-review";
import {
	cardSheetsForSource,
	cardsFromSheet,
	type ReviewCard,
} from "@tedix/api-contract/utils/card-review-sheet";
import { cardIsDue } from "@tedix/api-contract/utils/card-schedule";
import type * as z from "zod";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { learningFeedbackContractRouter } from "../rpc/routers/learning-feedback";
import { readVisibleOutputRevision } from "../rpc/routers/os-output-access";
import { listVisibleWorkspaceSheets } from "../rpc/routers/os-output-sheet-visibility";
import type { workAppInventory } from "./attention-deck-config";

export async function factoryAutonomyHistory(
	context: BaseContext,
	sources: z.infer<typeof DecisionDeckConfigSchema>["factorySources"],
) {
	return sources.some((source) => source.scoring?.agentDecidableClasses.length)
		? call(
				learningFeedbackContractRouter.listInteractions,
				{
					scopeKind: "personal",
					limit: 200,
					surfaces: ["decision_deck", "decision_learning"],
				},
				{ context },
			)
		: { events: [] };
}

export async function factoryCards(
	context: BaseContext,
	sources: z.infer<typeof DecisionDeckConfigSchema>["factorySources"],
	now: Date,
	timeZone: string,
	spaces: Awaited<ReturnType<typeof workAppInventory>>["spaces"],
) {
	if (!sources.length)
		return {
			cards: [] as Array<{ card: ReviewCard; revision: number }>,
			complete: true,
		};
	// Match useVisibleCardSources: shared apps may bind other people's workspaces.
	// The caller's active, authorized workspace inventory defines which bindings apply.
	const visible = new Map(spaces.items.map((space) => [space.id, space]));
	let complete = !spaces.truncated;
	const workspaces = [
		...new Set(sources.map((source) => source.workspaceId)),
	].filter((id) => visible.has(id));
	const visibleWorkspaces = workspaces.map((id) => visible.get(id)!);
	const inventories = await listVisibleWorkspaceSheets(
		context,
		visibleWorkspaces,
		200,
	);
	for (const entry of inventories.values()) complete &&= !entry.truncated;
	// Configured sources win when multiple bindings select the same sheet.
	const selected = new Set<string>();
	const groups = await Promise.all(
		sources.flatMap((source, sourceIndex) =>
			cardSheetsForSource(
				source,
				inventories.get(source.workspaceId)?.items ?? [],
			)
				.filter((sheet) => {
					if (selected.has(sheet.id)) return false;
					selected.add(sheet.id);
					return true;
				})
				.map(async (sheet) => {
					const entry = inventories.get(source.workspaceId)!;
					const output = entry.items.find((row) => row.id === sheet.id)!;
					const revision = await readVisibleOutputRevision(
						context,
						output,
						entry.revisions?.get(output.id),
					);
					const body = revision.content;
					if (body.kind !== "sheet")
						throw createError(
							ErrorCodes.CONFLICT,
							"Configured card output is not a sheet",
						);
					const parsed = cardsFromSheet({
						source,
						sourceIndex,
						outputId: sheet.id,
						sheetTitle: sheet.title,
						runCreatedAt: sheet.createdAt,
						body,
					});
					if ("missing" in parsed)
						throw createError(
							ErrorCodes.CONFLICT,
							"Configured card columns are missing",
						);
					return parsed.cards
						.filter((card) => cardIsDue(card, now, timeZone))
						.map((card) => ({
							card,
							revision: revision.revision,
						}));
				}),
		),
	);
	const loaded = groups.flat();
	const kept = new Set(
		scoredCards(
			loaded.map((entry) => entry.card),
			sources,
			now,
		),
	);
	return { cards: loaded.filter((entry) => kept.has(entry.card)), complete };
}

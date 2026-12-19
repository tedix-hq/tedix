import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import type { DecisionLearningModel } from "@tedix/api-contract/schemas/decision-learning";
import { listUserConfigsByKeys } from "@tedix/db/queries/user-configs";
import type { UserConfig } from "@tedix/db/schema/user-configs";
import { requireOrgId } from "../rpc/org-scope";
import type { BaseContext } from "../rpc/orpc";
import { prepareDeckCardFace } from "./deck-card-face";
import { displayDeckCard } from "./deck-card-face-display";
import { cardReaderPreferences } from "./decision-card-reader-preferences";
import {
	formatDraftPreferences,
	loadDraftPreferenceBase,
	withDecisionLearningConfig,
	type DraftPreferenceBase,
} from "./decision-learning";

type ReaderPreferences = Awaited<ReturnType<typeof cardReaderPreferences>>;

export async function prepareDeckCardFaces(
	context: BaseContext,
	cards: DeckCard[],
	model?: DecisionLearningModel,
	retry = false,
) {
	const unavailable = new Set<string>();
	const deferred = new Set<string>();
	const writingContexts = new Map<
		string | undefined,
		Promise<[string, ReaderPreferences]>
	>();
	let readerPreferences: Promise<ReaderPreferences> | undefined;
	let draftPreferenceBase: Promise<DraftPreferenceBase | null> | undefined;
	const writingContext = (card: DeckCard) => async () => {
		const classId = card.decision?.classId;
		let pending = writingContexts.get(classId);
		if (!pending) {
			const viewerId = context.descopeUserId ?? context.userId ?? null;
			const orgId = requireOrgId(context);
			readerPreferences ??= cardReaderPreferences(context.db, orgId, viewerId);
			draftPreferenceBase ??= model?.config
				? withDecisionLearningConfig(context.db, orgId, model.config, () =>
						loadDraftPreferenceBase(context.db, orgId, viewerId),
					)
				: loadDraftPreferenceBase(context.db, orgId, viewerId);
			pending = Promise.all([
				draftPreferenceBase.then((base) =>
					formatDraftPreferences(base, classId),
				),
				readerPreferences,
			]);
			writingContexts.set(classId, pending);
		}
		return pending;
	};
	let storedConfigs: Promise<Map<string, UserConfig>> | undefined;
	const readStoredConfig = (key: {
		userId: string;
		namespace: string;
		key: string;
	}): Promise<UserConfig | null> => {
		if (!storedConfigs) {
			const orgId = requireOrgId(context);
			storedConfigs = listUserConfigsByKeys(context.db, {
				userId: key.userId,
				namespace: key.namespace,
				keys: cards.map((card) => `${orgId}:${card.id}`),
			}).then((rows) => new Map(rows.map((row) => [row.key, row])));
		}
		return storedConfigs.then((rows) => rows.get(key.key) ?? null);
	};
	const faces = await Promise.all(
		cards.map((card) =>
			prepareDeckCardFace(
				context,
				card,
				false,
				model,
				() => unavailable.add(card.id),
				() => deferred.add(card.id),
				retry,
				writingContext(card),
				readStoredConfig,
			),
		),
	);
	const missing = cards
		.map((card, index) => ({ card, index }))
		.filter(({ card, index }) => !faces[index] && !deferred.has(card.id))
		.slice(0, 3);
	const generation = Promise.all(
		missing.map(async ({ card, index }) => {
			const face = await prepareDeckCardFace(
				context,
				card,
				true,
				model,
				() => unavailable.add(card.id),
				undefined,
				retry,
				writingContext(card),
			);
			if (!context.waitUntil) faces[index] = face;
		}),
	).catch(() => {});
	// RPC hosts without an execution context must finish the bounded work before returning.
	if (context.waitUntil) context.waitUntil(generation);
	else await generation;
	return cards.map((card, index) =>
		displayDeckCard(card, faces[index], unavailable.has(card.id)),
	);
}

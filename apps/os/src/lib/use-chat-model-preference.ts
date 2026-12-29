/**
 * The model a person last chose in chat, kept on their own preference row so
 * it follows them to another browser and is not inherited by the next person
 * on this one. Both chats read and write the same value.
 */

import {
	parseModelRef,
	type WorkspaceChatModelChoice,
} from "@tedix/api-contract/schemas/model-catalog";
import { runsOnOwnAi } from "@tedix/api-contract/schemas/model-fallback";
import type { OsUserPreferences } from "@tedix/api-contract/schemas/user-settings";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { osApi } from "@/lib/api";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { isRevisionConflict } from "@/lib/use-os-preferences";

const WORKERS_AI_PREFIX = "workers-ai/";

/** Workspace chat names a Workers AI model by its bare `@cf/...` id. */
export function workspaceModelIdForRef(ref: string | null): string | null {
	if (!ref) return null;
	return ref.startsWith(WORKERS_AI_PREFIX)
		? ref.slice(WORKERS_AI_PREFIX.length)
		: ref;
}

export function refForWorkspaceModelId(id: string): string {
	return id.startsWith("@cf/") ? `${WORKERS_AI_PREFIX}${id}` : id;
}

/** A model and, when known, that it ran on the person's own AI. */
export type ChatModelUse = { modelId: string; ownModel?: true };

/**
 * The model a workspace chat's picker shows. A choice made in this chat comes
 * first. A chat with messages stays on the model it last used; a new chat
 * starts on the person's remembered model. A Tedix model that is no longer
 * offered is skipped, ending at the first offered one, and named as `replaced`
 * when the chat last used it. One on the person's or
 * organization's own AI is never replaced: it is returned as `gone`, so the
 * person chooses before anything uses Tedix credits.
 */
export function workspaceChatModel(input: {
	offered: ReadonlyArray<Pick<WorkspaceChatModelChoice, "id" | "payer">>;
	pickedHere: ChatModelUse | null;
	lastUsed: ChatModelUse | null;
	remembered: ChatModelUse | null;
}): { id?: string; gone?: string; replaced?: string } {
	// Nothing is gone before the workspace has said what it offers.
	if (!input.offered.length) return {};
	// The model this chat last used is no longer offered; the person is told.
	let replaced: { replaced?: string } = {};
	for (const use of [input.pickedHere, input.lastUsed, input.remembered]) {
		if (!use) continue;
		const offer = input.offered.find(({ id }) => id === use.modelId);
		const own = use.ownModel || runsOnOwnAi(use.modelId);
		if (offer && (!own || runsOnOwnAi(offer.id, offer)))
			return { id: offer.id, ...replaced };
		if (own) return { gone: use.modelId };
		if (use === input.lastUsed) replaced = { replaced: use.modelId };
	}
	return { id: input.offered[0]?.id, ...replaced };
}

// Saves run one at a time and only the newest pick is written, so two quick
// picks end on the second one however long the server takes over each.
const CHAT_PREFERENCE_FIELDS = [
	"conversationModelRef",
	"conversationTediId",
	"conversationReasoningEffort",
	"recentModelRefs",
] as const;
type ChatPreferenceField = (typeof CHAT_PREFERENCE_FIELDS)[number];
type PendingChatPreferences = Partial<
	Pick<OsUserPreferences, ChatPreferenceField>
>;
const saves = new WeakMap<
	ReturnType<typeof useQueryClient>,
	{
		queue: Promise<void>;
		pending: Partial<
			Record<ChatPreferenceField, { patch: PendingChatPreferences }>
		>;
	}
>();

function useChatPreference<Field extends ChatPreferenceField>(field: Field) {
	const queryClient = useQueryClient();
	const query = useQuery(userPreferencesQueryOptions());

	const save = useCallback(
		(value: Exclude<OsUserPreferences[Field], undefined>) => {
			const state = saves.get(queryClient) ?? {
				queue: Promise.resolve(),
				pending: {},
			};
			saves.set(queryClient, state);
			const pick = { patch: { [field]: value } };
			state.pending[field] = pick;
			const key = userPreferencesQueryOptions().queryKey;
			queryClient.setQueryData(
				key,
				(current) =>
					current && {
						...current,
						preferences: { ...current.preferences, ...pick.patch },
					},
			);
			state.queue = state.queue
				.then(async () => {
					if (state.pending[field] !== pick) return;
					for (let attempt = 0; attempt < 3; attempt++) {
						const fresh = await osApi.userSettings.getPreferences({});
						try {
							const saved =
								fresh.preferences[field] === value
									? fresh
									: await osApi.userSettings.updatePreferences({
											expectedRevision: fresh.revision,
											expectedScope: fresh.scope,
											preferences: { ...fresh.preferences, ...pick.patch },
										});
							if (state.pending[field] === pick) delete state.pending[field];
							const preferences = { ...saved.preferences };
							for (const key of CHAT_PREFERENCE_FIELDS) {
								Object.assign(preferences, state.pending[key]?.patch);
							}
							queryClient.setQueryData(key, { ...saved, preferences });
							return;
						} catch (error) {
							if (attempt === 2 || !isRevisionConflict(error)) throw error;
						}
					}
				})
				.catch(() => {
					if (state.pending[field] === pick) delete state.pending[field];
				});
		},
		[field, queryClient],
	);

	return {
		value: query.data?.preferences[field],
		/** The stored choice is known, or known to be unreadable. */
		settled: !query.isPending,
		/** A failed save leaves the choice applied to this page only. */
		save,
	};
}

export function useChatModelPreference() {
	const { value, settled, save } = useChatPreference("conversationModelRef");
	return {
		modelRef: value ?? null,
		settled,
		save: useCallback(
			(modelRef: string) => {
				if (parseModelRef(modelRef)) save(modelRef);
			},
			[save],
		),
	};
}

/** The chat models a person picked last, newest first, on their preference row. */
export function useRecentChatModels() {
	const { value, settled, save } = useChatPreference("recentModelRefs");
	const add = useCallback(
		(modelRef: string) => {
			// Before the list is known, saving would drop what it holds.
			if (!settled || !parseModelRef(modelRef) || value?.[0] === modelRef)
				return;
			save(
				[modelRef, ...(value ?? []).filter((ref) => ref !== modelRef)].slice(
					0,
					5,
				),
			);
		},
		[save, settled, value],
	);
	return { recents: value ?? [], add };
}

export function useChatTediPreference() {
	return useChatPreference("conversationTediId");
}

export function useChatEffortPreference() {
	const { value, save } = useChatPreference("conversationReasoningEffort");
	return { value: value ?? undefined, save };
}

const favoriteSaves = new WeakMap<
	ReturnType<typeof useQueryClient>,
	Promise<void>
>();

/**
 * The chat models a person starred, kept on their preference row. A star shows
 * at once and the newest list is what ends up saved.
 */
export function useFavoriteChatModels() {
	const queryClient = useQueryClient();
	const query = useQuery(userPreferencesQueryOptions());
	const favorites = query.data?.preferences.favoriteModelRefs ?? [];

	const toggle = useCallback(
		(modelRef: string) => {
			if (!parseModelRef(modelRef)) return;
			const key = userPreferencesQueryOptions().queryKey;
			const current = queryClient.getQueryData(key);
			if (!current) return;
			const before = current.preferences.favoriteModelRefs ?? [];
			const next = before.includes(modelRef)
				? before.filter((ref) => ref !== modelRef)
				: [...before, modelRef];
			queryClient.setQueryData(key, {
				...current,
				preferences: { ...current.preferences, favoriteModelRefs: next },
			});
			favoriteSaves.set(
				queryClient,
				(favoriteSaves.get(queryClient) ?? Promise.resolve())
					.then(async () => {
						// Only the newest list is written; an older save is skipped.
						const latest =
							queryClient.getQueryData(key)?.preferences.favoriteModelRefs ??
							[];
						for (let attempt = 0; attempt < 3; attempt++) {
							const fresh = await osApi.userSettings.getPreferences({});
							try {
								const saved = await osApi.userSettings.updatePreferences({
									expectedRevision: fresh.revision,
									expectedScope: fresh.scope,
									preferences: {
										...fresh.preferences,
										favoriteModelRefs: latest,
									},
								});
								queryClient.setQueryData(key, {
									...saved,
									preferences: {
										...saved.preferences,
										favoriteModelRefs:
											queryClient.getQueryData(key)?.preferences
												.favoriteModelRefs ?? latest,
									},
								});
								return;
							} catch (error) {
								if (attempt === 2 || !isRevisionConflict(error)) throw error;
							}
						}
					})
					.catch(() => {
						// A failed save leaves the star on this page only.
					}),
			);
		},
		[queryClient],
	);

	return { favorites, toggle };
}

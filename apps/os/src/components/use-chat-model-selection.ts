import { homeChatModelRef } from "@/lib/home-chat-model";
import { useQuery } from "@tanstack/react-query";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import { useMemo, useState } from "react";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import { osQuery } from "@/lib/os-query-options";
import { modelsForNewSelection } from "@/lib/model-selection";
import {
	useChatModelPreference,
	useFavoriteChatModels,
	useRecentChatModels,
} from "@/lib/use-chat-model-preference";
import { composerImageRefusal } from "@/components/chat-attachments";

export function useChatModelSelection({
	conversationId,
	runSet,
	localWorkersAi,
}: {
	conversationId: string | null;
	runSet: HomeRunSet | undefined;
	localWorkersAi: boolean;
}) {
	const [pickedModel, setPickedModel] = useState<{
		conversationId: string | null;
		ref: string;
	} | null>(null);
	const modelCatalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
	});
	const modelsDevCatalog = useQuery({
		...osQuery.modelCatalog.listProviderModels.queryOptions({ input: {} }),
		staleTime: 5 * 60_000,
	});
	const resolvableModels = useMemo(
		() => modelCatalog.data?.models.filter((model) => model.allowed) ?? [],
		[modelCatalog.data],
	);
	const selectableModels = useMemo(
		() => modelsForNewSelection(resolvableModels),
		[resolvableModels],
	);
	const unavailableModels = useMemo(
		() =>
			(modelCatalog.data?.models ?? []).flatMap((model) =>
				!model.allowed &&
				model.selectable &&
				model.deniedBy?.filter === "provider_spend_limit"
					? [{ ...model, reason: model.deniedBy.detail }]
					: [],
			),
		[modelCatalog.data],
	);
	const modelPreference = useChatModelPreference();
	const favoriteModels = useFavoriteChatModels();
	const recentModels = useRecentChatModels();
	const { ref: selectedModelRef, gone: goneModelRef = null } =
		modelPreference.settled && (conversationId === null || runSet)
			? homeChatModelRef({
					models: resolvableModels,
					conversationId,
					runs: runSet?.runs ?? [],
					pickedHere:
						pickedModel?.conversationId === conversationId
							? pickedModel.ref
							: null,
					remembered: modelCatalog.data?.ownChatDefaultRef
						? null
						: modelPreference.modelRef,
					chatDefault: modelCatalog.data?.personChatModelRef,
					ownChatDefault: modelCatalog.data?.ownChatDefaultRef ?? undefined,
					routedDefault: modelCatalog.data?.routing.modelRef,
				})
			: { ref: null };
	const selectedModel = resolvableModels.find(
		(model) => model.ref === selectedModelRef,
	);
	const selectedModelLabel =
		selectedModel?.presentation?.displayName ??
		selectedModel?.label ??
		selectedModelRef ??
		"The selected model";
	// Image capability gate. A MIME type says what the file is; it says nothing
	// about whether the model can read it, and the two were conflated here.
	//
	// `selectionPending` covers both halves of "not resolved YET": the query is
	// in flight, or the conversation history or preference has not settled.
	// Everything else with a null ref is a resolved nothing — an empty allow-list or a failed catalog — and says so.
	const modelSelectionPending =
		modelCatalog.isPending ||
		(selectedModelRef === null &&
			goneModelRef === null &&
			resolvableModels.length > 0);
	const imageRefusal = localWorkersAi
		? "The local inference model is configured by the launcher. Its image support is not verified here; send text instead."
		: composerImageRefusal({
				models: resolvableModels,
				selectedRef: selectedModelRef,
				modelLabel: selectedModelLabel,
				selectionPending: modelSelectionPending,
			});
	const selectModel = (ref: string) => {
		setPickedModel({ conversationId, ref });
		modelPreference.save(ref);
		recentModels.add(ref);
	};
	return {
		setPickedModel,
		selectModel,
		modelsDevCatalog,
		resolvableModels,
		selectableModels,
		unavailableModels,
		favoriteModels,
		recentModels: recentModels.recents,
		defaultModelRef:
			modelCatalog.data?.personChatModelRef ??
			modelCatalog.data?.routing.modelRef ??
			null,
		selectedModelRef,
		goneModelRef,
		imageRefusal,
	};
}

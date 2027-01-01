import { isOwnPlanModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import { runsOnOwnAi } from "@tedix/api-contract/schemas/model-fallback";
import { useCallback, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import {
	refForWorkspaceModelId,
	useChatEffortPreference,
	useChatModelPreference,
	useRecentChatModels,
	type ChatModelUse,
	workspaceChatModel,
	workspaceModelIdForRef,
} from "@/lib/use-chat-model-preference";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";

/** One message starts at most this many chats beyond the first. */
const MAX_EXTRA_MODELS = 3;

export function useWorkspaceConversationModel({
	conversationId: paneConversationId,
	personChat,
	sideChat = false,
	state: {
		conversationId: assignedId,
		conversationModel: openedWith,
		models,
		turns,
	},
}: {
	/** The conversation the pane shows; null for a new chat. */
	conversationId: string | null;
	personChat: boolean;
	/** A side chat asks one model at a time once it has started. */
	sideChat?: boolean;
	state: Pick<
		WorkspaceChatState,
		"conversationId" | "conversationModel" | "models" | "turns"
	>;
}) {
	// A new chat gets its id with the first message, before the pane follows.
	const conversationId = paneConversationId ?? assignedId;
	const modelPreference = useChatModelPreference();
	const effortPreference = useChatEffortPreference();
	const { add: addRecentModel } = useRecentChatModels();
	const modelCatalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
	});
	const [pickedModel, setPickedModel] = useState<{
		conversationId: string | null;
		use: ChatModelUse;
	} | null>(null);
	// The pick moves to the id the new chat gets. It must not wait under
	// "no conversation" for the next new chat.
	useEffect(() => {
		if (paneConversationId === null && assignedId !== null)
			setPickedModel((picked) =>
				picked?.conversationId === null
					? { ...picked, conversationId: assignedId }
					: picked,
			);
	}, [paneConversationId, assignedId]);
	// Shift-click picks further models to ask as well.
	const [extraModels, setExtraModels] = useState<string[]>([]);
	useEffect(() => {
		// A pick belongs to the chat it was made in.
		setExtraModels([]);
		if (paneConversationId === null) return;
		// Opening a chat instead of starting one drops the pick for a new chat.
		setPickedModel((picked) =>
			picked?.conversationId === null ? null : picked,
		);
	}, [paneConversationId]);
	// A started chat compares two answers, so it takes one further model.
	const mostExtra = paneConversationId === null ? MAX_EXTRA_MODELS : 1;
	const toggleModel = useCallback(
		(value: string) =>
			setExtraModels((ids) =>
				ids.includes(value)
					? ids.filter((id) => id !== value)
					: [...ids, value].slice(-mostExtra),
			),
		[mostExtra],
	);
	const clearExtraModels = useCallback(() => setExtraModels([]), []);
	const saveModelPreference = modelPreference.save;
	const selectModel = useCallback(
		(value: string) => {
			setPickedModel({
				conversationId,
				use: {
					modelId: value,
					...(runsOnOwnAi(
						value,
						models.find(({ id }) => id === value),
					)
						? { ownModel: true }
						: {}),
				},
			});
			setExtraModels([]);
			if (!isOwnPlanModelId(value))
				addRecentModel(refForWorkspaceModelId(value));
			// A pick in a person's chat stays in that chat: the remembered
			// model belongs to the ordinary workspace chats. A person's own plan is
			// a choice for one chat, so it is never remembered for the next.
			if (!personChat && !isOwnPlanModelId(value))
				saveModelPreference(refForWorkspaceModelId(value));
		},
		[addRecentModel, conversationId, models, personChat, saveModelPreference],
	);
	const pickedHere =
		pickedModel?.conversationId === conversationId ? pickedModel.use : null;
	// What a message asked for, by the id the picker lists. The name a reply
	// carries is the provider's own and often matches no listed model. A report
	// repeats the model of an earlier message, so it is not a newer choice.
	const lastAsked = turns.findLast(
		(turn) => turn.requestedModelId && !turn.runReport && !turn.commandReport,
	);
	const lastNamed = turns.findLast((turn) => turn.model)?.model;
	const lastUsed: ChatModelUse | null = lastAsked?.requestedModelId
		? { modelId: lastAsked.requestedModelId, ownModel: lastAsked.ownModel }
		: (openedWith ??
			// The provider's own name for a model says nothing about who pays.
			(lastNamed && models.some(({ id }) => id === lastNamed)
				? { modelId: lastNamed }
				: null));
	// What the organization chose on its own AI starts every new chat.
	const ownDefault = modelCatalog.data?.ownChatDefaultRef;
	const rememberedId = workspaceModelIdForRef(
		personChat || ownDefault
			? (modelCatalog.data?.personChatModelRef ?? null)
			: modelPreference.modelRef,
	);
	const {
		id: modelId,
		gone,
		replaced,
	} = workspaceChatModel({
		offered: models,
		pickedHere,
		lastUsed,
		remembered:
			// An administrator's default is not this person's choice to repeat.
			rememberedId && ownDefault
				? { modelId: rememberedId, ownModel: true }
				: rememberedId &&
					  (!personChat || models.some(({ id }) => id === rememberedId))
					? { modelId: rememberedId }
					: null,
	});
	const goneModelId =
		gone ??
		(ownDefault &&
		rememberedId &&
		!pickedHere &&
		!lastUsed &&
		!modelCatalog.data?.models.some(
			(model) =>
				model.ref === ownDefault &&
				model.allowed &&
				model.selectable &&
				model.payer === "tenant",
		)
			? rememberedId
			: undefined);
	// A person's chat names a model only when the person picked one here or
	// the conversation already has one. Otherwise the workspace applies the
	// administrator's default, also when this page has not loaded it yet.
	const sentModelId = personChat
		? modelId === pickedHere?.modelId || modelId === lastUsed?.modelId
			? modelId
			: undefined
		: modelId;
	// Until the default is known, the picker of a person's chat shows no
	// model instead of the first offered one.
	const shownModelId =
		personChat && !sentModelId && modelCatalog.isPending ? undefined : modelId;
	const efforts = models.find(
		({ id }) => id === shownModelId,
	)?.reasoningEfforts;
	const reasoningEffort =
		effortPreference.value && efforts?.includes(effortPreference.value)
			? effortPreference.value
			: undefined;
	// The first pick is the one the box names.
	const canAskSeveral = conversationId === null || !sideChat;
	const extraModelIds = canAskSeveral
		? extraModels.filter(
				(id) => id !== modelId && models.some((model) => model.id === id),
			)
		: [];
	return {
		shownModelId,
		/** The person's own AI this chat ran on, now that it can't answer. */
		goneModelId,
		/** The model this chat used until now, when it is no longer offered. */
		replacedModelId: replaced,
		sentModelId:
			extraModelIds.length || reasoningEffort ? modelId : sentModelId,
		efforts,
		reasoningEffort,
		selectEffort: effortPreference.save,
		selectModel,
		extraModelIds,
		toggleModel: canAskSeveral ? toggleModel : undefined,
		clearExtraModels,
	};
}

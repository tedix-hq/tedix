import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import {
	refForWorkspaceModelId,
	useChatModelPreference,
	workspaceChatModelId,
	workspaceModelIdForRef,
} from "@/lib/use-chat-model-preference";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";

export function useWorkspaceConversationModel({
	conversationId,
	personChat,
	models,
	turns,
}: {
	conversationId: string | null;
	personChat: boolean;
	models: WorkspaceChatState["models"];
	turns: WorkspaceChatState["turns"];
}) {
	const modelPreference = useChatModelPreference();
	const modelCatalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
		enabled: personChat,
	});
	const [pickedModel, setPickedModel] = useState<{
		conversationId: string | null;
		id: string;
	} | null>(null);
	const saveModelPreference = modelPreference.save;
	const selectModel = useCallback(
		(value: string) => {
			setPickedModel({ conversationId, id: value });
			// A pick in a person's chat stays in that chat: the remembered
			// model belongs to the ordinary workspace chats.
			if (!personChat) saveModelPreference(refForWorkspaceModelId(value));
		},
		[conversationId, personChat, saveModelPreference],
	);
	const pickedHere =
		pickedModel?.conversationId === conversationId ? pickedModel.id : null;
	const lastAnswered = turns.findLast((turn) => turn.model)?.model ?? null;
	const modelId = workspaceChatModelId({
		offered: models,
		pickedHere,
		lastAnswered,
		remembered: workspaceModelIdForRef(
			personChat
				? (modelCatalog.data?.personChatModelRef ?? null)
				: modelPreference.modelRef,
		),
	});
	// A person's chat names a model only when the person picked one here or
	// the conversation already has one. Otherwise the workspace applies the
	// administrator's default, also when this page has not loaded it yet.
	const sentModelId = personChat
		? workspaceChatModelId({
				offered: models.filter(
					({ id }) => id === pickedHere || id === lastAnswered,
				),
				pickedHere,
				lastAnswered,
				remembered: null,
			})
		: modelId;
	// Until the default is known, the picker of a person's chat shows no
	// model instead of the first offered one.
	const shownModelId =
		personChat && !sentModelId && modelCatalog.isPending ? undefined : modelId;
	return { shownModelId, sentModelId, selectModel };
}

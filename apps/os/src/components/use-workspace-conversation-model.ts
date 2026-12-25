import { useCallback, useEffect, useState } from "react";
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
	conversationId: paneConversationId,
	personChat,
	state: {
		conversationId: assignedId,
		conversationModelId: openedWithModelId,
		models,
		turns,
	},
}: {
	/** The conversation the pane shows; null for a new chat. */
	conversationId: string | null;
	personChat: boolean;
	state: Pick<
		WorkspaceChatState,
		"conversationId" | "conversationModelId" | "models" | "turns"
	>;
}) {
	// A new chat gets its id with the first message, before the pane follows.
	const conversationId = paneConversationId ?? assignedId;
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
	// What a message asked for, by the id the picker lists. The name a reply
	// carries is the provider's own and often matches no listed model. A report
	// repeats the model of an earlier message, so it is not a newer choice.
	const lastUsed =
		turns.findLast(
			(turn) => turn.requestedModelId && !turn.runReport && !turn.commandReport,
		)?.requestedModelId ??
		openedWithModelId ??
		turns.findLast((turn) => turn.model)?.model ??
		null;
	const modelId = workspaceChatModelId({
		offered: models,
		pickedHere,
		lastUsed,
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
					({ id }) => id === pickedHere || id === lastUsed,
				),
				pickedHere,
				lastUsed,
				remembered: null,
			})
		: modelId;
	// Until the default is known, the picker of a person's chat shows no
	// model instead of the first offered one.
	const shownModelId =
		personChat && !sentModelId && modelCatalog.isPending ? undefined : modelId;
	return { shownModelId, sentModelId, selectModel };
}

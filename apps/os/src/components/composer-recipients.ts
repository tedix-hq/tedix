import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { mayPickWorkspaceTedi } from "@tedix/api-contract/utils/workspace-guest-tedi";
import { useState } from "react";
import { isAuthorizationError } from "@/lib/orpc-error";
import {
	tediDetailQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import { WORKSPACE_TEDI_RESOURCE } from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	workspaceDetailQueryOptions,
	workspacePresenceQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { mentionedPeople } from "@/lib/workspace-chat-notify";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";

/** The picker's value when the person chose the workspace agent itself. */
export const WORKSPACE_AGENT = "agent";

/** The first answer to this read is still on its way. */
const isLoading = (read: UseQueryResult) =>
	read.data === undefined && read.fetchStatus !== "idle";

export function useComposerRecipients({
	workspaceId,
	draftConversationId,
	state,
	pinnedTediId,
	disabledReason,
}: {
	workspaceId: string;
	draftConversationId: string | null;
	state: WorkspaceChatState;
	pinnedTediId: string | null;
	disabledReason: string | null;
}) {
	const [pickedTediId, setPickedTediId] = useState<string | null>(null);
	const canPick = disabledReason === null && !pinnedTediId;
	const tedis = useQuery({
		...tediRosterQueryOptions(100, { status: "active" }),
		enabled: canPick,
		staleTime: 60_000,
	});
	const workspaceDetail = useQuery({
		...workspaceDetailQueryOptions(workspaceId),
		enabled: canPick,
		staleTime: 60_000,
	});
	const defaultTediId = workspaceDetail.data?.workspace.defaultTediId ?? null;
	const listed = tedis.data?.data ?? [];
	// The roster is one page; a default tedi outside it is read by its id, so
	// the picker names the tedi that actually answers.
	const defaultTediRead = useQuery({
		...tediDetailQueryOptions(defaultTediId ?? ""),
		enabled:
			defaultTediId !== null &&
			tedis.isSuccess &&
			!listed.some((tedi) => tedi.id === defaultTediId),
		staleTime: 60_000,
	});
	const roster =
		defaultTediRead.data && !listed.some((tedi) => tedi.id === defaultTediId)
			? [...listed, defaultTediRead.data]
			: listed;
	// A personal tedi's owner is recorded under the sign-in id, the one the
	// presence read returns, never the account profile's id.
	const presence = useQuery({
		...workspacePresenceQueryOptions(workspaceId),
		enabled:
			disabledReason === null &&
			roster.some((tedi) => tedi.scope === "personal"),
	});
	const ownerId = presence.data?.userId;
	// The tedis this workspace links come first: they are the ones set up for
	// its work, and the rest of the organization's tedis follow by name.
	const resources = useQuery({
		...workspaceResourcesQueryOptions(workspaceId),
		enabled: canPick,
		staleTime: 60_000,
	});
	const linkedTediIds = new Set(
		(resources.data?.items ?? [])
			.filter(
				(row) =>
					row.providerId === WORKSPACE_TEDI_RESOURCE.providerId &&
					row.resourceType === WORKSPACE_TEDI_RESOURCE.resourceType,
			)
			.map((row) => row.providerResourceId),
	);
	const rank = (id: string) =>
		id === defaultTediId ? 0 : linkedTediIds.has(id) ? 1 : 2;
	const recipients = roster
		.filter((tedi) => mayPickWorkspaceTedi(tedi, ownerId))
		.map((tedi) => ({ id: tedi.id, name: tedi.displayName ?? tedi.name }))
		.sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
	// Answers when nobody is picked; offered only when this person may pick it.
	const defaultTedi = recipients.find((tedi) => tedi.id === defaultTediId);
	const savedRecipient = state.conversations.find(
		(row) => row.id === draftConversationId,
	)?.tediId;
	const displayedTediId =
		pickedTediId ??
		(savedRecipient === undefined ? defaultTediId : savedRecipient);
	const pickedTedi = recipients.find((tedi) => tedi.id === displayedTediId);
	const tediLabel = (tedi: { id: string; name: string }) =>
		tedi.id === defaultTedi?.id
			? `${tedi.name} (workspace default)`
			: linkedTediIds.has(tedi.id)
				? `${tedi.name} (in this workspace)`
				: tedi.name;
	const loading = [tedis, workspaceDetail, defaultTediRead, presence].some(
		isLoading,
	);
	// Someone who may not read the tedis can name none, so nothing is missing.
	const failed =
		canPick &&
		!loading &&
		tedis.data === undefined &&
		!isAuthorizationError(tedis.error);
	return {
		recipients,
		pickedTediId,
		pickedTedi,
		setPickedTediId,
		tediLabel,
		/** Whether `recipients` can already tell who an @ mention names. */
		roster: loading
			? ("loading" as const)
			: failed
				? ("failed" as const)
				: ("ready" as const),
		reloadRoster: () => void tedis.refetch(),
	};
}

/** The text names someone with an @; an email address does not count. */
export const hasMention = (text: string) =>
	/(?<![\p{L}\p{N}])@[\p{L}\p{N}]/u.test(text);

export function resolveComposerAnswerer(
	draft: string,
	{
		recipients,
		pickedTediId,
		pickedTedi,
	}: Pick<
		ReturnType<typeof useComposerRecipients>,
		"recipients" | "pickedTediId" | "pickedTedi"
	>,
) {
	const mentioned = mentionedPeople(
		draft,
		recipients.map(({ id, name }) => [id, name]),
	);
	if (mentioned.length === 1) return mentioned[0];
	if (pickedTediId === WORKSPACE_AGENT) return WORKSPACE_AGENT;
	// Nobody picked: the store applies the workspace default.
	return pickedTediId ? pickedTedi?.id : undefined;
}

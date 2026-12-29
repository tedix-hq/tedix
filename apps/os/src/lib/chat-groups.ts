import {
	type QueryClient,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	applyChatGroupsChange,
	type ChatGroup,
	type ChatGroups,
	type ChatGroupsChange,
} from "@tedix/api-contract/schemas/chat-groups";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { offerUndo } from "@/lib/undo-toast";

const NONE: ChatGroup[] = [];
const CHANGE_KEY = ["change-chat-groups"];

const groupsQueryOptions = () => ({
	...osQuery.workspaceUnread.chatGroups.queryOptions({ input: {} }),
	// A change on another device or by an agent arrives with the unread notice.
	meta: LIVE_QUERY_META,
	staleTime: 60_000,
});

/** Only the last of several changes in a row may replace what is shown. */
const isLastChange = (queryClient: QueryClient) =>
	queryClient.isMutating({ mutationKey: CHANGE_KEY }) === 1;

/** The person's own groups in their chat list, and how they change them. */
export function useChatGroups() {
	const queryClient = useQueryClient();
	const { queryKey } = groupsQueryOptions();
	const saved = useQuery(groupsQueryOptions()).data?.groups;
	const groups = saved ?? NONE;
	const { mutate } = useMutation({
		mutationKey: CHANGE_KEY,
		// One after another, so the last thing done is the last thing kept.
		scope: { id: CHANGE_KEY[0]! },
		mutationFn: (change: ChatGroupsChange) =>
			osApi.workspaceUnread.changeChatGroups(change),
		onMutate: async (change) => {
			await queryClient.cancelQueries({ queryKey });
			// The server names a new group, so that one waits for its answer.
			if (change.action === "create") return;
			queryClient.setQueryData<ChatGroups>(queryKey, (shown) =>
				shown ? applyChatGroupsChange(shown.groups, change) : shown,
			);
		},
		onSuccess: (result) => {
			if (result.refused) toast.error(result.refused);
			if (isLastChange(queryClient))
				queryClient.setQueryData<ChatGroups>(queryKey, {
					groups: result.groups,
				});
		},
		onError: (error) => {
			toast.error(errorMessage(error, "Could not change your chat folders."));
			void queryClient.invalidateQueries({ queryKey });
		},
	});
	return {
		groups,
		/** Known to have none, not just still loading. */
		none: saved?.length === 0,
		change: (change: ChatGroupsChange) => mutate(change),
		remove: (group: ChatGroup) => {
			mutate({ action: "remove", groupId: group.id });
			offerUndo("Folder removed. Its chats are still in your list.", () =>
				mutate({
					action: "create",
					name: group.name,
					chatIds: group.chatIds.slice(0, 200),
				}),
			);
		},
	};
}
export type ChatGroupsControl = ReturnType<typeof useChatGroups>;

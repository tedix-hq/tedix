import { LocalTaskChatSchema } from "@tedix/api-contract/schemas/local-folder";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { isLocalSession } from "@/lib/local-inference";
import { osQuery } from "@/lib/os-query-options";
import { isLiveAttempt } from "@/lib/work-check-state";

type Attempt = Parameters<typeof isLiveAttempt>[0] & {
	metadata?: Record<string, unknown> | null;
};

/** The chat in which Tedi does a task on this Mac, and whether it needs the person. */
export function useLocalTaskChat(attempt: Attempt | undefined) {
	const chat = LocalTaskChatSchema.safeParse(attempt?.metadata?.localChat).data;
	const live = Boolean(
		isLocalSession() && chat && attempt && isLiveAttempt(attempt),
	);
	const state = useQuery({
		...osQuery.osWorkspaces.workspaces.localTask.queryOptions({
			input: {
				workspaceId: chat?.workspaceId ?? "",
				turnId: chat?.turnId ?? "",
			},
		}),
		enabled: live,
		refetchInterval: 3_000,
	});
	return {
		href:
			chat &&
			`/chat?conversation=${encodeURIComponent(`ws:${chat.workspaceId}:${chat.chatId}`)}`,
		needsApproval: live && Boolean(state.data?.approvals),
	};
}

export function LocalTaskApproval({ href }: { href: string }) {
	return (
		<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
			<Text as="p">Tedi needs your approval to go on.</Text>
			<Link href={href}>Review it in the chat</Link>
		</div>
	);
}

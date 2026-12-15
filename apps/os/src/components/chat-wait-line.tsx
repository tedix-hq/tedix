import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import { homeConversationWaitsQueryOptions } from "@/lib/query-options/home";
import { osQuery } from "@/lib/os-query-options";
import { formatDateTime } from "@/lib/time";
import { useTediNames } from "@/lib/use-tedi-names";
import type { HomeConversationWait } from "@tedix/api-contract/schemas/kernel-conversations";

/** The status words, exported for tests. */
export function conversationWaitText(
	wait: HomeConversationWait,
	tediName: string | undefined,
): string {
	const tedi = tediName ?? "A tedi";
	const provider = wait.appName ?? wait.providerId;
	if (wait.followsRun)
		return `${tedi} is following ${provider} updates until the run finishes`;
	const waiting = `${tedi} is waiting for ${provider} to report back`;
	if (!wait.checkInAt) return waiting;
	const time = formatDateTime(new Date(wait.checkInAt), {
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	return `${waiting}. Checks in at ${time} if nothing arrives`;
}

/**
 * One quiet line above the composer for each trigger that will wake a tedi in
 * this conversation, with a way to stop waiting. Hidden while loading, on
 * error, or when nothing is waiting.
 */
export function ConversationWaitLines({
	conversationId,
	runActivity,
}: {
	conversationId: string;
	/** Changes when a run starts or finishes, which can add or end a wait. */
	runActivity: string;
}) {
	const queryClient = useQueryClient();
	const tediNames = useTediNames();
	const options = homeConversationWaitsQueryOptions(conversationId);
	const waits = useQuery({
		...options,
		staleTime: 15_000,
		refetchInterval: (query) =>
			query.state.data?.waits.length ? 30_000 : false,
		refetchIntervalInBackground: false,
	});
	const lastActivity = useRef(runActivity);
	const { refetch } = waits;
	useEffect(() => {
		if (lastActivity.current === runActivity) return;
		lastActivity.current = runActivity;
		void refetch();
	}, [runActivity, refetch]);
	const stop = useMutation({
		...osQuery.kernelRuntime.stopConversationWait.mutationOptions(),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: options.queryKey }),
	});

	const rows = waits.isError ? [] : (waits.data?.waits ?? []);
	if (rows.length === 0) return null;
	return (
		<div
			data-slot="chat-wait-lines"
			className="mx-auto flex w-full max-w-3xl flex-col gap-1 px-1"
		>
			{rows.map((wait) => (
				<div
					key={wait.id}
					role="status"
					className="flex min-w-0 items-center gap-2"
				>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="min-w-0 break-words"
					>
						{conversationWaitText(wait, tediNames[wait.tediId])}
					</Text>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						loading={
							stop.isPending && stop.variables?.subscriptionId === wait.id
						}
						onClick={() =>
							stop.mutate({ conversationId, subscriptionId: wait.id })
						}
					>
						Stop waiting
					</Button>
				</div>
			))}
			{stop.error ? (
				<Text as="span" role="label" tone="error">
					{errorMessage(stop.error, "Could not stop waiting. Try again.")}
				</Text>
			) : null}
		</div>
	);
}

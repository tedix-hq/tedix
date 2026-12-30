import { GitDiff } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense } from "react";
import {
	chatPanelTabHref,
	openInPanel,
	useChatPanel,
} from "@/components/chat-panel-context";
import { ChatCard } from "@/components/workspace-chat-card";
import { buttonVariants } from "@/components/kumo/button";
import { useWorkItemRun } from "@/components/work-item-run";
import type { AgentRunRef } from "@/lib/agent-run-result";
import { isAuthorizationError, isNotFoundError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { pollingBackoff } from "@/lib/polling-backoff";

const AgentRunCardView = lazy(async () => ({
	default: (await import("@/components/agent-run-card-view")).AgentRunCardView,
}));

/** The run card with its own data: reads the run and keeps it current. */
export function AgentRunCard({
	agentRun,
	children,
	selectedAttemptId,
	inPanel = false,
}: {
	agentRun: AgentRunRef;
	selectedAttemptId?: string;
	inPanel?: boolean;
	children?: ReactNode;
}) {
	const {
		run,
		failed,
		runError,
		attempt,
		viewerId,
		ownMessageIds,
		send,
		stop,
	} = useWorkItemRun(agentRun.workItemId);
	const panel = useChatPanel();
	const title = agentRun.title || "Agent run";
	const changes = {
		kind: "changes" as const,
		id: agentRun.workItemId,
		title,
	};
	const denied = isAuthorizationError(runError);
	const showRun = !denied && !isNotFoundError(runError);
	const targetChanged = Boolean(
		selectedAttemptId && run && run.attemptId !== selectedAttemptId,
	);
	const waiting = showRun && run?.attemptId === null && !attempt;
	const requests = useQuery({
		...osQuery.workInteractions.listInbox.queryOptions({
			input: { workItemId: agentRun.workItemId, states: ["open"], limit: 50 },
		}),
		enabled: waiting,
		staleTime: 0,
		refetchInterval: (query) =>
			pollingBackoff(
				query,
				waiting && !document.hidden ? 120_000 : false,
				300_000,
				query.state.data?.data,
			),
	});
	const hold = requests.data?.data.find(
		({ request }) => request.metadata?.source === "lane-dispatch-blocker",
	);
	return (
		<Suspense
			fallback={
				<li className="flex w-full min-w-0 justify-start">
					<ChatCard
						className="max-w-[860px] flex-1"
						title={title}
						meta="Loading the run…"
					/>
				</li>
			}
		>
			<AgentRunCardView
				agentRun={agentRun}
				children={children}
				run={showRun ? run : undefined}
				failed={failed || !showRun}
				readDenied={denied}
				stale={Boolean(runError) || targetChanged}
				targetChanged={targetChanged}
				attempt={showRun ? attempt : undefined}
				permissionHold={requests.isError ? undefined : hold?.request.prompt}
				viewerId={viewerId}
				ownMessageIds={ownMessageIds}
				answering={send.isPending}
				onInterrupt={send.mutateAsync}
				onStop={stop.mutateAsync}
				stopping={stop.isPending}
				stopError={stop.error}
				onOpenTask={openInPanel(inPanel ? null : panel, {
					kind: "run",
					id: agentRun.workItemId,
					title,
					executor: agentRun.executor,
				})}
				actions={
					panel && showRun && attempt?.metadata?.repository ? (
						<a
							href={chatPanelTabHref(changes)}
							onClick={openInPanel(panel, changes)}
							className={buttonVariants({ variant: "link", size: "sm" })}
						>
							<GitDiff size={11} aria-hidden />
							Changes
						</a>
					) : null
				}
			/>
		</Suspense>
	);
}

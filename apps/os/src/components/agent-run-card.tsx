import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { AgentRunCardView } from "@/components/agent-run-card-view";
import { useWorkItemRun } from "@/components/work-item-run";
import type { AgentRunRef } from "@/lib/agent-run-result";
import { osQuery } from "@/lib/os-query-options";
import { pollingBackoff } from "@/lib/polling-backoff";

/** The run card with its own data: reads the run and keeps it current. */
export function AgentRunCard({
	agentRun,
	children,
}: {
	agentRun: AgentRunRef;
	children?: ReactNode;
}) {
	const { run, failed, attempt, viewerId, ownMessageIds, send, stop } =
		useWorkItemRun(agentRun.workItemId, true);
	const waiting = run?.attemptId === null && !attempt;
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
		<AgentRunCardView
			agentRun={agentRun}
			children={children}
			run={run}
			failed={failed}
			attempt={attempt}
			permissionHold={hold?.request.prompt}
			viewerId={viewerId}
			ownMessageIds={ownMessageIds}
			answering={send.isPending}
			onInterrupt={send.mutateAsync}
			onStop={() => stop.mutateAsync()}
			stopping={stop.isPending}
			stopError={stop.error}
		/>
	);
}

import { useQuery } from "@tanstack/react-query";
import type { AgentRun } from "@tedix/api-contract/schemas/work-agent-runs";
import { Badge } from "@/components/kumo/badge";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { osQuery } from "@/lib/os-query-options";
import { STEP_LABEL } from "@/lib/work-step-label";

const STATE_LABEL: Record<AgentRun["state"], string> = {
	waiting_for_runner: "Waiting for a computer",
	running: "Running",
	ended: "Ended",
};

/** The chat a run came from can be opened only when /chat knows its id. */
function chatSearch(chatId: string | null): string | null {
	return chatId && /^(home:|ws:)/.test(chatId) ? chatId : null;
}

/** The agent runs this tedi started, as `list_agent_runs` reports them. */
export function TediAgentRuns({ tediId }: { tediId: string }) {
	const list = useQuery({
		...osQuery.workItems.listAgentRuns.queryOptions({
			input: { tediId, state: "all", limit: 20 },
		}),
		refetchInterval: 15_000,
	});
	return (
		<section className="grid min-w-0 gap-3" aria-label="Runs">
			<Text role="body" weight="semibold">
				Runs
			</Text>
			<ListState
				query={list}
				label="runs"
				isEmpty={list.data?.runs.length === 0}
				empty={
					<ListEmpty
						title="No runs yet"
						description={`This tedi has not started any runs in the last ${list.data?.windowDays} days. Ask it to do something in a chat and its runs appear here.`}
						action={
							<OsRouterLink to="/chat" search={{}} className="underline">
								Open chat
							</OsRouterLink>
						}
					/>
				}
			>
				<ul className="grid gap-3">
					{list.data?.runs.map((run) => {
						const conversation = chatSearch(run.chatId);
						return (
							<li key={run.workItemId} className="grid gap-1">
								<div className="flex flex-wrap items-center gap-2">
									<Badge variant="secondary">{STATE_LABEL[run.state]}</Badge>
									<OsRouterLink
										to="/work/items/$workItemId"
										params={{ workItemId: run.workItemId }}
										className="underline"
									>
										{run.title || "Agent run"}
									</OsRouterLink>
									{conversation ? (
										<OsRouterLink
											to="/chat"
											search={{ conversation }}
											className="underline"
										>
											Chat
										</OsRouterLink>
									) : null}
								</div>
								<Text role="label" tone="secondary" className="break-words">
									{run.lastStep
										? `Newest step (${STEP_LABEL[run.lastStep.kind]}): ${run.lastStep.text}`
										: "No steps yet"}
									{run.pendingFollowUps
										? ` · ${run.pendingFollowUps} follow-up${run.pendingFollowUps === 1 ? "" : "s"} not applied`
										: ""}
									{run.reason ? ` · ${run.reason.detail}` : ""}
								</Text>
							</li>
						);
					})}
				</ul>
			</ListState>
		</section>
	);
}

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkspaceMemoryMode } from "@tedix/api-contract/schemas/memory-revision";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { Button } from "./kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "./kumo/dialog";
import { Link } from "./kumo/link";
import { WorkspaceChatBriefActivity } from "./workspace-chat-brief-activity";
import { WorkspaceChatBriefLearning } from "./workspace-chat-brief-learning";
import { WorkspaceChatBriefRevisions } from "./workspace-chat-brief-revisions";
import { WorkspaceMemoryPolicy } from "./workspace-memory-policy";

function proposeBrief(change: string) {
	return `Read area.brief from workspace memory. If there is a pending revision, show it for review instead of replacing it. Otherwise merge ${change} with the approved brief. Keep the goal, constraints, decisions, source Work IDs and open questions under 1,800 characters. Omit personal details, speculation and execution logs. If anything changed, write a pending workspace memory revision at area.brief and show the differences. Do not approve it.`;
}

export function WorkspaceChatBrief({
	workspaceId,
	state,
	conversationId,
	select,
	onFreshChat,
	freshChatDisabled,
	ask,
	canWrite,
}: {
	workspaceId: string;
	state: WorkspaceChatState;
	conversationId: string | null;
	select: (id: string) => void;
	onFreshChat: () => void;
	freshChatDisabled: boolean;
	ask?: (request: string) => string | undefined;
	canWrite: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [policyOpen, setPolicyOpen] = useState(false);
	const queryClient = useQueryClient();
	const briefOptions = osQuery.osWorkspaces.workspaces.readBrief.queryOptions({
		input: { workspaceId },
	});
	const brief = useQuery({
		...briefOptions,
		staleTime: 15_000,
		refetchInterval: open ? 15_000 : false,
	});
	const review = useMutation({
		mutationFn: (input: {
			revisionId: string;
			decision: "approve" | "reject";
		}) =>
			osApi.osWorkspaces.workspaces.reviewBriefMemory({
				workspaceId,
				...input,
			}),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: briefOptions.queryKey }),
	});
	const setMemoryMode = useMutation({
		mutationFn: (mode: WorkspaceMemoryMode) =>
			osApi.osWorkspaces.workspaces.setMemoryMode({ workspaceId, mode }),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: briefOptions.queryKey }),
	});
	const latestReport = state.turns.findLast(
		(turn) =>
			turn.replyDone && (turn.runReport || turn.model === "workspace-memory"),
	)?.turnId;
	useEffect(() => {
		if (!latestReport) return;
		void queryClient.invalidateQueries({
			queryKey: osQuery.osWorkspaces.workspaces.readBrief.queryKey({
				input: { workspaceId },
			}),
		});
	}, [latestReport, queryClient, workspaceId]);
	const requests = state.conversations.filter((row) => row.pendingApprovals);
	const running = state.conversations.filter(
		(row) => row.running && !row.pendingApprovals,
	);
	const navigate = (id: string) => {
		setOpen(false);
		select(id);
	};
	const send = (request: string) => {
		if (ask?.(request)) setOpen(false);
	};
	const reviewCount = requests.length + (brief.data?.pendingCount ?? 0);
	return (
		<>
			<Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
				Brief{reviewCount ? ` · ${reviewCount}` : ""}
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent size="lg">
					<DialogHeader>
						<DialogTitle>Workspace brief</DialogTitle>
					</DialogHeader>
					<div className="grid max-h-[65vh] gap-4 overflow-y-auto type-tedix-body">
						<p>
							Fresh chats keep this workspace and leave the old transcript
							behind. Supported agents can recall approved workspace notes.
							Pending decisions are excluded from recall.
						</p>
						{brief.isError ? (
							<div role="alert">
								Could not load workspace memory.{" "}
								<Button size="sm" onClick={() => void brief.refetch()}>
									Retry
								</Button>
							</div>
						) : brief.data ? (
							<>
								{brief.data.canManageMemory && (
									<WorkspaceChatBriefLearning
										brief={brief.data}
										pendingMode={
											setMemoryMode.isPending
												? setMemoryMode.variables
												: undefined
										}
										modeError={setMemoryMode.isError}
										onModeChange={setMemoryMode.mutate}
										send={ask ? send : undefined}
									/>
								)}
								<details
									aria-label="Memory policy"
									onToggle={(event) => setPolicyOpen(event.currentTarget.open)}
								>
									<summary>Memory policy</summary>
									{policyOpen && (
										<WorkspaceMemoryPolicy workspaceId={workspaceId} />
									)}
								</details>
								<WorkspaceChatBriefRevisions
									brief={brief.data}
									onReview={canWrite ? review.mutate : undefined}
									reviewPending={review.isPending}
									reviewError={review.isError}
								/>
							</>
						) : (
							<p role="status">Loading workspace memory…</p>
						)}
						<div className="flex flex-wrap gap-2">
							{conversationId && (
								<Button
									size="sm"
									disabled={freshChatDisabled}
									onClick={() => {
										setOpen(false);
										onFreshChat();
									}}
								>
									Fresh chat
								</Button>
							)}
							{ask && canWrite && conversationId && (
								<Button
									size="sm"
									variant="outline"
									onClick={() =>
										send(proposeBrief("the confirmed decisions in this chat"))
									}
								>
									Ask to update brief
								</Button>
							)}
						</div>
						<div className="flex flex-wrap gap-4">
							<Link href="/work?tab=needs-you">Needs you</Link>
							<Link href="/work?tab=in-progress">In progress</Link>
							<Link href="/brain">Brain</Link>
						</div>
						<WorkspaceChatBriefActivity
							requests={requests}
							running={running}
							turns={state.turns}
							conversationId={conversationId}
							open={open}
							onSelect={navigate}
						/>
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

import { Notebook } from "@phosphor-icons/react";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { useEffect, useRef, useState } from "react";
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
import { Text } from "./kumo/text";
import { WorkspaceChatBriefActivity } from "./workspace-chat-brief-activity";
import { WorkspaceChatBriefLearning } from "./workspace-chat-brief-learning";
import { WorkspaceChatBriefRevisions } from "./workspace-chat-brief-revisions";
import {
	BriefChanges,
	newMessagesLabel,
	useWorkspaceChatReturn,
} from "./workspace-chat-return";
import { WorkspaceMemoryPolicy } from "./workspace-memory-policy";

function proposeBrief(change: string) {
	return `Read area.brief from workspace memory. If there is a pending revision, show it for review instead of replacing it. Otherwise merge ${change} with the approved brief. Keep the goal, constraints, decisions, source Work IDs and open questions under 1,800 characters. Omit personal details, speculation and execution logs. If anything changed, write a pending workspace memory revision at area.brief and show the differences. Do not approve it.`;
}

export function WorkspaceChatBrief({
	connected,
	workspaceId,
	state,
	conversationId,
	select,
	onFreshChat,
	freshChatDisabled,
	catchingUp,
	unread,
	loadEarlier,
	ask,
	canWrite,
}: {
	connected: boolean;
	workspaceId: string;
	state: WorkspaceChatState;
	conversationId: string | null;
	select: (id: string) => void;
	onFreshChat: () => void;
	freshChatDisabled: boolean;
	catchingUp: boolean;
	unread?: ReadonlyMap<string, number>;
	loadEarlier?: () => void;
	ask?: (request: string) => string | undefined;
	canWrite: boolean;
}) {
	const [open, setOpen] = useState(false);
	const changes = useWorkspaceChatReturn(
		workspaceId,
		state,
		connected && !catchingUp && state.conversationId === conversationId,
	);
	const [seen, setSeen] = useState<typeof changes>([]);
	const unseen = changes.filter((change) => !seen.includes(change));
	const [policyOpen, setPolicyOpen] = useState(false);
	const memoryHeading = useRef<HTMLHeadingElement>(null);
	const queryClient = useQueryClient();
	const briefOptions = osQuery.osWorkspaces.workspaces.readBrief.queryOptions({
		input: { workspaceId },
	});
	const brief = useQuery({
		...briefOptions,
		staleTime: 15_000,
		meta: LIVE_QUERY_META,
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
	const navigate = (id: string) => {
		setOpen(false);
		select(id);
	};
	const send = (request: string) => {
		if (ask?.(request)) setOpen(false);
	};
	const reviewCount =
		state.conversations.filter((row) => row.pendingApprovals).length +
		(brief.data?.pendingCount ?? 0);
	const messages = unseen.reduce(
		(total, change) =>
			total + ("messages" in change ? (change.messages ?? 0) : 0),
		0,
	);
	const label = unseen.length
		? unseen.every((change) => "messages" in change && change.messages)
			? newMessagesLabel(messages)
			: `Catch up · ${unseen.length}`
		: reviewCount
			? `Brief · ${reviewCount}`
			: "Brief";
	return (
		<>
			<Button
				variant="ghost"
				size="sm"
				className="shrink-0"
				aria-label={label}
				title="Workspace brief"
				onClick={() => {
					setSeen(changes);
					setOpen(true);
				}}
			>
				<Notebook
					aria-hidden
					className={label === "Brief" ? "sm:hidden" : "hidden"}
				/>
				<span className={label === "Brief" ? "hidden sm:inline" : undefined}>
					{label}
				</span>
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent size="lg">
					<DialogHeader>
						<DialogTitle>Workspace brief</DialogTitle>
					</DialogHeader>
					<div className="grid max-h-[65vh] gap-4 overflow-y-auto type-tedix-body">
						<BriefChanges changes={changes} select={navigate} />
						<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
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
							<Button
								size="sm"
								variant="ghost"
								onClick={() => memoryHeading.current?.focus()}
							>
								Workspace memory
							</Button>
							<Link href="/work?tab=needs-you">All requests</Link>
							<Link href="/work?tab=in-progress">All active work</Link>
						</div>
						{open && (
							<WorkspaceChatBriefActivity
								workspaceId={workspaceId}
								conversations={state.conversations}
								turns={state.turns}
								conversationId={conversationId}
								hasEarlier={state.hasEarlier}
								catchingUp={catchingUp}
								unread={unread}
								loadEarlier={loadEarlier}
								onSelect={navigate}
							/>
						)}
						<h3 ref={memoryHeading} tabIndex={-1} className="type-tedix-label">
							Workspace memory
						</h3>
						<Text as="p" role="caption" tone="secondary">
							A fresh chat leaves the old messages behind. Supported agents can
							still recall approved workspace notes. Pending notes stay out of
							recall.
						</Text>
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
							<Link href="/brain">Brain</Link>
						</div>
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

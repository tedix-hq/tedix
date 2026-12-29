import { KumoTabs } from "./kumo/tabs";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { lazy, Suspense, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkspaceMemoryMode } from "@tedix/api-contract/schemas/memory-revision";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { Button } from "./kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "./kumo/dialog";
import { Link } from "./kumo/link";
import { Text } from "./kumo/text";
import { LoadingArea } from "./loading-area";
import {
	BriefChanges,
	newMessagesLabel,
	useWorkspaceChatReturn,
} from "./workspace-chat-return";

// The window opens on request; the button is in every chat.
const WorkspaceChatBriefActivity = lazy(async () => ({
	default: (await import("./workspace-chat-brief-activity"))
		.WorkspaceChatBriefActivity,
}));
const TediKeepsNote = lazy(async () => ({
	default: (await import("./workspace-chat-brief-learning")).TediKeepsNote,
}));
const WorkspaceChatBriefLearning = lazy(async () => ({
	default: (await import("./workspace-chat-brief-learning"))
		.WorkspaceChatBriefLearning,
}));
const WorkspaceChatBriefRevisions = lazy(async () => ({
	default: (await import("./workspace-chat-brief-revisions"))
		.WorkspaceChatBriefRevisions,
}));
const WorkspaceMemoryPolicy = lazy(async () => ({
	default: (await import("./workspace-memory-policy")).WorkspaceMemoryPolicy,
}));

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
	const [tab, setTab] = useState<"catch-up" | "memory">("catch-up");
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
	const chatReviews = state.conversations.filter(
		(row) => row.pendingApprovals,
	).length;
	const memoryReviews = brief.data?.pendingCount ?? 0;
	const reviewCount = chatReviews + memoryReviews;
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
			? `Catch up · ${reviewCount}`
			: "Catch up";
	return (
		<>
			<Button
				variant="ghost"
				size="sm"
				className={
					// A phone keeps the room for the title until something is new.
					label === "Catch up" ? "shrink-0 max-sm:hidden" : "shrink-0"
				}
				data-chat-catch-up
				aria-label={label}
				title="What is new and what tedis remember here"
				onClick={() => {
					// Open on the notes to review when they are the only thing waiting.
					setTab(
						!unseen.length && !chatReviews && memoryReviews
							? "memory"
							: "catch-up",
					);
					setSeen(changes);
					setOpen(true);
				}}
			>
				{label}
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent size="lg">
					<DialogHeader>
						<DialogTitle>Catch up</DialogTitle>
						<DialogDescription>
							What happened in this workspace, and what tedis remember about it.
						</DialogDescription>
					</DialogHeader>
					<KumoTabs
						aria-label="Catch up"
						variant="underline"
						value={tab}
						onValueChange={(value) => setTab(value as typeof tab)}
						tabs={[
							{ value: "catch-up", label: "What's new" },
							{
								value: "memory",
								label: memoryReviews ? `Memory · ${memoryReviews}` : "Memory",
							},
						]}
					/>
					{tab === "catch-up" ? (
						<div className="grid max-h-[60vh] gap-5 overflow-y-auto type-tedix-body">
							<BriefChanges changes={changes} select={navigate} />
							{open && (
								<Suspense fallback={<LoadingArea className="h-24" />}>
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
								</Suspense>
							)}
							<div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-kumo-line pt-4">
								{conversationId && (
									<Button
										size="sm"
										disabled={freshChatDisabled}
										onClick={() => {
											setOpen(false);
											onFreshChat();
										}}
									>
										Start a new chat
									</Button>
								)}
								<Link href="/work?tab=needs-you">
									Everything waiting for you
								</Link>
								<Link href="/work?tab=in-progress">All work in progress</Link>
							</div>
						</div>
					) : (
						<div className="grid max-h-[60vh] gap-5 overflow-y-auto type-tedix-body">
							<Text as="p" tone="secondary">
								Tedis remember approved notes about this workspace, even in a
								new chat. Notes waiting for your review are not used yet.
							</Text>
							{brief.isError ? (
								<div role="alert">
									Could not load what tedis remember.{" "}
									<Button size="sm" onClick={() => void brief.refetch()}>
										Try again
									</Button>
								</div>
							) : brief.data ? (
								<Suspense fallback={<LoadingArea className="h-60" />}>
									<WorkspaceChatBriefRevisions
										brief={brief.data}
										onReview={canWrite ? review.mutate : undefined}
										reviewPending={review.isPending}
										reviewError={review.isError}
										onUpdate={
											ask && canWrite && conversationId
												? () =>
														send(
															proposeBrief(
																"the confirmed decisions in this chat",
															),
														)
												: undefined
										}
									/>
									{brief.data.canManageMemory ? (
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
									) : (
										<TediKeepsNote />
									)}
									<details
										onToggle={(event) =>
											setPolicyOpen(event.currentTarget.open)
										}
									>
										<summary>Rules for what may be remembered</summary>
										{policyOpen && (
											<Suspense fallback={<LoadingArea className="h-24" />}>
												<WorkspaceMemoryPolicy workspaceId={workspaceId} />
											</Suspense>
										)}
									</details>
								</Suspense>
							) : (
								<p role="status">Loading…</p>
							)}
							<div className="border-t border-kumo-line pt-4">
								<Link href="/brain">See everything in Brain</Link>
							</div>
						</div>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}

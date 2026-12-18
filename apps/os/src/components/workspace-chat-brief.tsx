import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	AREA_BRIEF_KEY,
	type WorkspaceMemoryMode,
	type WorkspaceMemoryChange,
} from "@tedix/api-contract/schemas/memory-revision";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { formatDateTime } from "@/lib/time";
import { Button } from "./kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "./kumo/dialog";
import { Link } from "./kumo/link";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./kumo/select";
import { launchedRuns } from "./workspace-chat-linked-work";
import { WorkspaceMemoryPolicy } from "./workspace-memory-policy";

function memoryText(value: unknown) {
	if (typeof value === "string") return value;
	if (
		value &&
		typeof value === "object" &&
		"lesson" in value &&
		typeof value.lesson === "string"
	)
		return value.lesson;
	return JSON.stringify(value, null, 2);
}

function proposeBrief(change: string) {
	return `Read area.brief from workspace memory. If there is a pending revision, show it for review instead of replacing it. Otherwise merge ${change} with the approved brief. Keep the goal, constraints, decisions, source Work IDs and open questions under 1,800 characters. Omit personal details, speculation and execution logs. If anything changed, write a pending workspace memory revision at area.brief and show the differences. Do not approve it.`;
}

function WorkspaceMemoryChanges({
	changes,
	send,
}: {
	changes: WorkspaceMemoryChange[];
	send?: (request: string) => void;
}) {
	return (
		<ul className="grid gap-2 pt-2">
			{changes.map((change) => {
				const action = change.active ? "Undo" : "Restore";
				return (
					<li
						key={`${change.revisionId}:${change.writtenAt}`}
						className="grid gap-1 break-words rounded-lg bg-kumo-tint p-3"
					>
						<p>
							<strong>{change.topic}</strong> · {change.lesson ?? "Retired"}
						</p>
						<p className="text-kumo-subtle">
							{change.reason} {formatDateTime(change.writtenAt)} ·{" "}
							{change.active
								? "In recall"
								: change.heldBack
									? "Held back by memory policy"
									: "In history"}
						</p>
						<p className="text-kumo-subtle">Source {change.sourceId}</p>
						{send && (
							<div className="flex flex-wrap gap-2">
								<Button
									size="sm"
									variant="outline"
									onClick={() =>
										send(`Show workspace memory from ${change.sourceId}`)
									}
								>
									Inspect
								</Button>
								{change.head && (
									<Button
										size="sm"
										variant="outline"
										onClick={() =>
											send(
												`${action} workspace memory ${change.revisionId} from ${change.sourceId}`,
											)
										}
									>
										{action}
									</Button>
								)}
							</div>
						)}
					</li>
				);
			})}
		</ul>
	);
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
	const conversations = state.conversations.filter(
		(row) => row.pendingApprovals || row.running,
	);
	const requests = conversations.filter((row) => row.pendingApprovals);
	const tasks = new Map<
		string,
		{ title: string; status: string; result?: string }
	>();
	if (open)
		for (const turn of state.turns) {
			if (turn.conversationId !== conversationId) continue;
			for (const [id, run] of launchedRuns(turn))
				tasks.set(id, { title: run.title, status: "Started" });
			if (turn.agentRunAsk)
				tasks.set(turn.agentRunAsk.workItemId, {
					title: turn.agentRunAsk.title,
					status: "Question reported",
				});
			if (turn.runReport)
				tasks.set(turn.runReport.workItemId, {
					title: turn.runReport.title,
					status: "Run ended",
					result: turn.replyDone ? turn.reply : undefined,
				});
		}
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
									<section
										className="grid gap-2"
										aria-label="Workspace memory learning"
									>
										<div className="grid gap-1">
											<span>Workspace memory learning</span>
											<Select
												value={
													setMemoryMode.isPending
														? setMemoryMode.variables
														: brief.data.memoryMode
												}
												disabled={setMemoryMode.isPending}
												onValueChange={(mode) =>
													setMemoryMode.mutate(mode as WorkspaceMemoryMode)
												}
											>
												<SelectTrigger
													aria-label="Workspace memory learning"
													size="sm"
												>
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													<SelectItem value="manual">Manual</SelectItem>
													<SelectItem value="automatic">Automatic</SelectItem>
													<SelectItem value="off">Off</SelectItem>
												</SelectContent>
											</Select>
										</div>
										<p className="text-kumo-subtle">
											{
												{
													manual:
														"Review proposed lessons before they enter memory.",
													automatic: `Save supported run lessons and explicit decisions from you. Automatic lessons leave recall after ${brief.data.memoryPolicy?.retentionDays ?? 90} days.`,
													off: "Pause new learning. Saved memory and existing decisions remain available.",
												}[brief.data.memoryMode]
											}
										</p>
										{brief.data.memoryPolicy && (
											<p className="text-kumo-subtle">
												{brief.data.activeLessonCount} of{" "}
												{brief.data.memoryPolicy.activeNoteLimit} lessons in
												recall.
											</p>
										)}
										{setMemoryMode.isError && (
											<p role="alert">
												Could not change how this workspace learns.
											</p>
										)}
										<details>
											<summary>
												Memory changes in the last{" "}
												{brief.data.memoryPolicy?.digestDays ?? 7} days
											</summary>
											{brief.data.memoryDigest.length === 0 ? (
												<p className="text-kumo-subtle">
													No automatic memory changes.
												</p>
											) : (
												<WorkspaceMemoryChanges
													changes={brief.data.memoryDigest}
													send={ask ? send : undefined}
												/>
											)}
											<p className="pt-2 text-kumo-subtle">
												In chat, use “Remember for this workspace: Topic:
												Decision” to save a decision, or “Show workspace memory
												from YYYY-MM-DD” to inspect a date.
											</p>
										</details>
										{brief.data.memoryLessons.length > 0 && (
											<details>
												<summary>Saved and retired lessons</summary>
												<WorkspaceMemoryChanges
													changes={brief.data.memoryLessons}
													send={ask ? send : undefined}
												/>
											</details>
										)}
									</section>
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
								<section className="grid gap-1" aria-label="Approved brief">
									<h3>Approved brief</h3>
									{brief.data.approvedBrief ? (
										<>
											<p className="whitespace-pre-wrap break-words">
												{memoryText(brief.data.approvedBrief.value)}
											</p>
											<p className="text-kumo-subtle">
												Revision {brief.data.approvedBrief.revision} ·{" "}
												{formatDateTime(
													brief.data.approvedBrief.reviewedAt ??
														brief.data.approvedBrief.writtenAt,
												)}
											</p>
										</>
									) : (
										<p className="text-kumo-subtle">No approved brief yet.</p>
									)}
								</section>
								<section className="grid gap-2" aria-label="Memory health">
									<h3>Memory health</h3>
									<p>
										{brief.data.approvedKeys} approved notes ·{" "}
										{brief.data.pendingCount} brief or lesson revisions awaiting
										review
									</p>
									{brief.data.pending.map((proposal) => {
										const value = proposal.value;
										const workId =
											value &&
											typeof value === "object" &&
											"workItemId" in value &&
											typeof value.workItemId === "string"
												? value.workItemId
												: null;
										return (
											<div
												key={proposal.revisionId}
												className="grid gap-1 rounded-lg bg-kumo-tint p-3"
											>
												<h4>
													{proposal.key === AREA_BRIEF_KEY
														? "Proposed brief"
														: "Suggested lesson"}
												</h4>
												<p className="whitespace-pre-wrap break-words">
													{memoryText(value)}
												</p>
												{workId && (
													<Link
														href={`/work/items/${encodeURIComponent(workId)}`}
													>
														Source Work Item
													</Link>
												)}
												{canWrite && (
													<div className="flex gap-2">
														<Button
															size="sm"
															disabled={review.isPending}
															onClick={() =>
																review.mutate({
																	revisionId: proposal.revisionId,
																	decision: "approve",
																})
															}
														>
															Approve
														</Button>
														<Button
															size="sm"
															variant="outline"
															disabled={review.isPending}
															onClick={() =>
																review.mutate({
																	revisionId: proposal.revisionId,
																	decision: "reject",
																})
															}
														>
															Reject
														</Button>
													</div>
												)}
											</div>
										);
									})}
									{brief.data.pendingCount > brief.data.pending.length && (
										<p>
											Showing the latest {brief.data.pending.length} revisions.
										</p>
									)}
									{review.isError && (
										<p role="alert">
											Could not review this revision. The latest revisions are
											shown above.
										</p>
									)}
								</section>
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
						<section className="grid gap-1">
							<h3>Across this workspace</h3>
							{!conversations.length && (
								<p className="text-kumo-subtle">
									No running chats or approvals shown.
								</p>
							)}
							{[
								...requests,
								...conversations.filter((row) => !row.pendingApprovals),
							].map((row) => (
								<Button
									key={row.id}
									size="sm"
									variant="ghost"
									className="min-w-0 justify-between"
									onClick={() => navigate(row.id)}
								>
									<span className="truncate">
										{row.title || "Conversation"}
									</span>
									<span>
										{row.pendingApprovals
											? `Needs review · ${row.pendingApprovals}`
											: "Running"}
									</span>
								</Button>
							))}
						</section>
						{tasks.size > 0 && (
							<section className="grid gap-3">
								<h3>Tasks in this chat · latest loaded updates</h3>
								{Array.from(tasks)
									.reverse()
									.map(([id, task]) => (
										<div key={id} className="grid gap-1">
											<Link href={`/work/items/${encodeURIComponent(id)}`}>
												{task.title}
											</Link>
											<span className="text-kumo-subtle">{task.status}</span>
											{task.result && (
												<p className="line-clamp-3 break-words">
													{task.result}
												</p>
											)}
										</div>
									))}
							</section>
						)}
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

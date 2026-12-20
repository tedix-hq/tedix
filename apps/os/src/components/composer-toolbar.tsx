import { GearSix, Microphone, PaperPlaneRight } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { ComposerStopButton } from "./composer-stop-button";
import { Button } from "@/components/kumo/button";
import { ApprovalModePicker } from "./workspace-chat-approval-mode";
import type { useComposerDictation } from "@/lib/use-composer-dictation";
import type { WorkspaceChatClient } from "@/lib/workspace-chat-client";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";
import { mentionedPeople } from "@/lib/workspace-chat-notify";
import { localWorkersAiRouteLabel } from "@/lib/local-inference";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	tediDetailQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import {
	workspaceDetailQueryOptions,
	workspacePresenceQueryOptions,
} from "@/lib/query-options/workspaces";
import { mayPickWorkspaceTedi } from "@tedix/api-contract/utils/workspace-guest-tedi";

/** The picker's value when the person chose the workspace agent itself. */
export const WORKSPACE_AGENT = "agent";

export function useComposerRecipients({
	workspaceId,
	draftConversationId,
	state,
	pinnedTediId,
	disabledReason,
}: {
	workspaceId: string;
	draftConversationId: string | null;
	state: WorkspaceChatState;
	pinnedTediId: string | null;
	disabledReason: string | null;
}) {
	const [pickedTediId, setPickedTediId] = useState<string | null>(null);
	const tedis = useQuery({
		...tediRosterQueryOptions(100, { status: "active" }),
		enabled: disabledReason === null && !pinnedTediId,
		staleTime: 60_000,
	});
	const workspaceDetail = useQuery({
		...workspaceDetailQueryOptions(workspaceId),
		enabled: disabledReason === null && !pinnedTediId,
		staleTime: 60_000,
	});
	const defaultTediId = workspaceDetail.data?.workspace.defaultTediId ?? null;
	const listed = tedis.data?.data ?? [];
	// The roster is one page; a default tedi outside it is read by its id, so
	// the picker names the tedi that actually answers.
	const defaultTediRead = useQuery({
		...tediDetailQueryOptions(defaultTediId ?? ""),
		enabled:
			defaultTediId !== null &&
			tedis.isSuccess &&
			!listed.some((tedi) => tedi.id === defaultTediId),
		staleTime: 60_000,
	});
	const roster =
		defaultTediRead.data && !listed.some((tedi) => tedi.id === defaultTediId)
			? [...listed, defaultTediRead.data]
			: listed;
	// A personal tedi's owner is recorded under the sign-in id, the one the
	// presence read returns, never the account profile's id.
	const presence = useQuery({
		...workspacePresenceQueryOptions(workspaceId),
		enabled:
			disabledReason === null &&
			roster.some((tedi) => tedi.scope === "personal"),
	});
	const ownerId = presence.data?.userId;
	const recipients = roster
		.filter((tedi) => mayPickWorkspaceTedi(tedi, ownerId))
		.map((tedi) => ({ id: tedi.id, name: tedi.displayName ?? tedi.name }));
	// Answers when nobody is picked; offered only when this person may pick it.
	const defaultTedi = recipients.find((tedi) => tedi.id === defaultTediId);
	const savedRecipient = state.conversations.find(
		(row) => row.id === draftConversationId,
	)?.tediId;
	const displayedTediId =
		pickedTediId ??
		(savedRecipient === undefined ? defaultTediId : savedRecipient);
	const pickedTedi = recipients.find((tedi) => tedi.id === displayedTediId);
	const tediLabel = (tedi: { id: string; name: string }) =>
		tedi.id === defaultTedi?.id
			? `${tedi.name} (workspace default)`
			: tedi.name;
	return { recipients, pickedTediId, pickedTedi, setPickedTediId, tediLabel };
}

export function resolveComposerAnswerer(
	draft: string,
	{
		recipients,
		pickedTediId,
		pickedTedi,
	}: ReturnType<typeof useComposerRecipients>,
) {
	const mentioned = mentionedPeople(
		draft,
		recipients.map(({ id, name }) => [id, name]),
	);
	if (mentioned.length === 1) return mentioned[0];
	if (pickedTediId === WORKSPACE_AGENT) return WORKSPACE_AGENT;
	// Nobody picked: the store applies the workspace default.
	return pickedTediId ? pickedTedi?.id : undefined;
}

export function ComposerToolbar({
	children,
	workspaceId,
	modelControl,
	usage,
	slot,
	client,
	state,
	disabledReason,
	pinnedTediId,
	recipientPicker: { recipients, pickedTedi, tediLabel, setPickedTediId },
	canDictate,
	dictation,
	onStop,
	workingTurnId,
	draft,
	hasAttachments,
	uploadsBusy,
}: {
	children: ReactNode;
	workspaceId: string;
	modelControl: ReactNode;
	usage: ReactNode;
	slot: ReactNode;
	client: WorkspaceChatClient | null;
	state: WorkspaceChatState;
	disabledReason: string | null;
	pinnedTediId: string | null;
	recipientPicker: Pick<
		ReturnType<typeof useComposerRecipients>,
		"recipients" | "pickedTedi" | "tediLabel" | "setPickedTediId"
	>;
	canDictate: boolean;
	dictation: ReturnType<typeof useComposerDictation>;
	onStop: (() => void) | null;
	workingTurnId: string | null;
	draft: string;
	hasAttachments: boolean;
	uploadsBusy: boolean;
}) {
	const localAiRoute = localWorkersAiRouteLabel();
	const composerQueryClient = useQueryClient();
	const [raisingMode, setRaisingMode] = useState(false);
	const conversationId = state.conversationId;
	// Picking a mode above the workspace's limit raises the limit first; the
	// server refuses it for someone who may not change the workspace.
	const raiseApprovalMode = (mode: ApprovalMode) => {
		if (!client || !conversationId) return;
		setRaisingMode(true);
		void osApi.osWorkspaces.workspaces
			.setAgentAccess({ workspaceId, highestApprovalMode: mode })
			.then(() => {
				client.setApprovalMode(conversationId, mode);
				void composerQueryClient.invalidateQueries({
					queryKey: osQueryKeys.workspaces(),
				});
			})
			.catch((error: unknown) =>
				toast.error(
					errorMessage(error, "This workspace's approval limit wasn't changed"),
				),
			)
			.finally(() => setRaisingMode(false));
	};
	return (
		<div className="workspace-chat-composer-row">
			{children}
			<div className="workspace-chat-meta">
				{slot}
				{localAiRoute ? (
					<span
						className="type-tedix-caption text-kumo-subtle"
						title="Model requests are billed to your Cloudflare account"
					>
						{localAiRoute}
					</span>
				) : null}
				{modelControl ||
				(disabledReason === null &&
					(state.approvalMode || (!pinnedTediId && recipients.length > 0))) ? (
					<PopoverRoot>
						<Tooltip>
							<TooltipTrigger
								render={
									<PopoverTrigger
										render={
											<Button
												aria-label="Chat settings"
												className="text-kumo-subtle"
												size="icon-sm"
												type="button"
												variant="ghost"
											/>
										}
									/>
								}
							>
								<GearSix aria-hidden size={16} />
							</TooltipTrigger>
							<TooltipContent>Chat settings</TooltipContent>
						</Tooltip>
						<PopoverContent
							align="end"
							side="top"
							className="grid min-w-48 gap-2 p-3"
						>
							<PopoverTitle className="sr-only">Chat settings</PopoverTitle>
							{!pinnedTediId &&
							recipients.length > 0 &&
							disabledReason === null ? (
								<>
									<span className="type-tedix-label text-kumo-subtle">
										Agent
									</span>
									<Select
										value={pickedTedi?.id ?? ""}
										onValueChange={(id) =>
											setPickedTediId(id || WORKSPACE_AGENT)
										}
										disabled={client === null}
									>
										<SelectTrigger
											aria-label="Replying agent"
											className="workspace-chat-meta-button"
											size="sm"
										>
											<SelectValue>
												{pickedTedi ? pickedTedi.name : "Workspace agent"}
											</SelectValue>
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="">Workspace agent</SelectItem>
											{recipients.map((tedi) => (
												<SelectItem key={tedi.id} value={tedi.id}>
													{tediLabel(tedi)}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</>
							) : null}
							{conversationId &&
							state.approvalMode &&
							disabledReason === null ? (
								<>
									<span className="type-tedix-label text-kumo-subtle">
										Approval mode
									</span>
									<ApprovalModePicker
										state={state.approvalMode}
										onChange={(mode) =>
											client?.setApprovalMode(conversationId, mode)
										}
										onRaise={raiseApprovalMode}
										disabled={client === null || raisingMode}
									/>
								</>
							) : null}
							{state.commandRules.length > 0 && disabledReason === null ? (
								<Collapsible>
									<CollapsibleDefaultTrigger>
										Saved command rules
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent>
										<ul className="m-0 grid max-h-60 list-none gap-2 overflow-auto p-0">
											{state.commandRules.map(({ id, machine, input }) => (
												<li key={id} className="grid gap-1">
													<Text role="caption" tone="secondary">
														{sanitizeUntrustedText(machine)} ·{" "}
														{input.workspace || input.folder
															? sanitizeUntrustedText(
																	input.workspace ?? input.folder ?? "",
																)
															: "Chat’s working folder"}
														{input.background ? " · Background" : ""}
														{input.timeoutSeconds
															? ` · ${input.timeoutSeconds}s timeout`
															: ""}
													</Text>
													<code className="whitespace-pre-wrap break-all">
														{sanitizeUntrustedText(input.command)}
													</code>
													<Button
														size="sm"
														variant="outline"
														className="justify-self-start"
														disabled={
															!client?.removeCommandRule ||
															client.getSnapshot().connection.phase !== "open"
														}
														onClick={() => client?.removeCommandRule?.(id)}
													>
														Remove rule
													</Button>
												</li>
											))}
										</ul>
									</CollapsibleDefaultContent>
								</Collapsible>
							) : null}
							{modelControl && (
								<>
									<span className="type-tedix-label text-kumo-subtle">
										Model
									</span>
									{modelControl}
								</>
							)}
						</PopoverContent>
					</PopoverRoot>
				) : null}
				{usage}
			</div>
			<div className="workspace-chat-composer-actions">
				{canDictate && dictation.phase === "idle" && disabledReason === null ? (
					<Tooltip>
						<TooltipTrigger
							render={
								<Button
									aria-label="Start dictation"
									onClick={() => void dictation.start().catch(() => undefined)}
									size="icon-sm"
									type="button"
									variant="ghost"
								/>
							}
						>
							<Microphone aria-hidden />
						</TooltipTrigger>
						<TooltipContent>Dictate a message</TooltipContent>
					</Tooltip>
				) : null}
				{/* While the agent works and nothing is typed, the Send slot is
						    Stop. Typing turns it back into Send, which steers the turn. */}
				{onStop &&
				!draft.trim() &&
				!hasAttachments &&
				dictation.phase === "idle" ? (
					<ComposerStopButton
						runId={workingTurnId ?? "working"}
						onStop={onStop}
						tooltip="Stop. Messages the agent has not read come back here."
					/>
				) : (
					<Tooltip>
						<TooltipTrigger
							render={
								<Button
									aria-label="Send"
									disabled={
										disabledReason !== null ||
										uploadsBusy ||
										(!draft.trim() && !hasAttachments)
									}
									size="icon-sm"
									type="submit"
								/>
							}
						>
							<PaperPlaneRight aria-hidden />
						</TooltipTrigger>
						<TooltipContent>
							{onStop
								? "Send to the agent while it works (Enter). It reads this at its next step."
								: "Send (Enter). Shift+Enter adds a line."}
						</TooltipContent>
					</Tooltip>
				)}
			</div>
		</div>
	);
}

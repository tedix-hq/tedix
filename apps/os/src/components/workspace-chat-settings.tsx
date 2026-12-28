import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import {
	WORKSPACE_AGENT,
	type useComposerRecipients,
} from "./composer-recipients";
import { ChatModelSetting, ChatSettingsPopover } from "./chat-message-box";
import { Button } from "@/components/kumo/button";
import { Switch } from "@/components/kumo/switch";
import {
	setComposerFormatting,
	useComposerFormatting,
} from "@/lib/composer-formatting";
import {
	setHideFinishedSteps,
	useHideFinishedSteps,
} from "@/lib/chat-steps-setting";
import { ApprovalModePicker } from "./workspace-chat-approval-mode";
import type { WorkspaceChatClient } from "@/lib/workspace-chat-client";
import type { WorkspaceChatState } from "@/lib/workspace-chat-state";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import {
	setFollowUpBehavior,
	useFollowUpBehavior,
} from "@/lib/chat-follow-up-setting";
import { errorMessage } from "@/lib/orpc-error";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { osQueryKeys } from "@/lib/os-query-options";

/** What a workspace conversation can set: who replies, approvals and the model. */
export function WorkspaceChatSettings({
	workspaceId,
	modelControl,
	client,
	state,
	disabledReason,
	pinnedTediId,
	recipientPicker: { recipients, pickedTedi, tediLabel, setPickedTediId },
}: {
	workspaceId: string;
	modelControl: ReactNode;
	client: WorkspaceChatClient | null;
	state: WorkspaceChatState;
	disabledReason: string | null;
	pinnedTediId: string | null;
	recipientPicker: Pick<
		ReturnType<typeof useComposerRecipients>,
		"recipients" | "pickedTedi" | "tediLabel" | "setPickedTediId"
	>;
}) {
	const composerQueryClient = useQueryClient();
	const followUp = useFollowUpBehavior();
	const [raisingMode, setRaisingMode] = useState(false);
	const conversationId = state.conversationId;
	const formatting = useComposerFormatting();
	const formattingId = useId();
	const hideSteps = useHideFinishedSteps();
	const stepsId = useId();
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
		<ChatSettingsPopover>
			{!pinnedTediId && recipients.length > 0 && disabledReason === null ? (
				<>
					<span className="type-tedix-label text-kumo-subtle">Agent</span>
					<Select
						value={pickedTedi?.id ?? ""}
						onValueChange={(id) => setPickedTediId(id || WORKSPACE_AGENT)}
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
			{conversationId && state.approvalMode && disabledReason === null ? (
				<>
					<span className="type-tedix-label text-kumo-subtle">
						Approval mode
					</span>
					<ApprovalModePicker
						state={state.approvalMode}
						onChange={(mode) => client?.setApprovalMode(conversationId, mode)}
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
			{disabledReason === null ? (
				<>
					<span className="type-tedix-label text-kumo-subtle">
						Enter while the agent works
					</span>
					<Select
						value={followUp}
						onValueChange={(next) =>
							setFollowUpBehavior(next === "queue" ? "queue" : "steer")
						}
					>
						<SelectTrigger
							aria-label="Enter while the agent works"
							className="workspace-chat-meta-button"
							size="sm"
						>
							<SelectValue>
								{followUp === "queue" ? "Queue" : "Send now"}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="steer">Send now</SelectItem>
							<SelectItem value="queue">Queue</SelectItem>
						</SelectContent>
					</Select>
					<Text role="caption" tone="secondary">
						Send now reaches the running reply; Queue waits for it to finish.
						Ctrl or ⌘+Enter does the other.
					</Text>
				</>
			) : null}
			{modelControl && <ChatModelSetting>{modelControl}</ChatModelSetting>}
			<div className="flex items-center justify-between gap-3">
				<span className="type-tedix-label text-kumo-subtle" id={formattingId}>
					Format as you type
				</span>
				<Switch
					aria-labelledby={formattingId}
					checked={formatting}
					onCheckedChange={setComposerFormatting}
					size="sm"
				/>
			</div>
			<div className="flex items-center justify-between gap-3">
				<span className="type-tedix-label text-kumo-subtle" id={stepsId}>
					Hide steps of finished replies
				</span>
				<Switch
					aria-labelledby={stepsId}
					checked={hideSteps}
					onCheckedChange={setHideFinishedSteps}
					size="sm"
				/>
			</div>
		</ChatSettingsPopover>
	);
}

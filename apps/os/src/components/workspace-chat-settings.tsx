import { useQueryClient } from "@tanstack/react-query";
import { isLocalSession } from "@/lib/local-inference";
import { type ReactNode, useId, useState } from "react";
import { ChatSetting, ChatSettingsPopover } from "./chat-message-box";
import { Button } from "@/components/kumo/button";
import { Switch } from "@/components/kumo/switch";
import {
	composerFormattingSetting,
	finishedStepsSetting,
	followUpSetting,
} from "@/lib/browser-setting";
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
import { BookmarkSimple, LinkSimple } from "@phosphor-icons/react";
import { PROMPT_LINK_MAX } from "@/lib/chat-links";
import { copyPromptLink } from "./copy-prompt-link";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { osQueryKeys } from "@/lib/os-query-options";
import type { ModelReasoningEffort } from "@tedix/api-contract/schemas/model-catalog";

export interface ChatEffortSetting {
	options: readonly ModelReasoningEffort[];
	value?: ModelReasoningEffort;
	onSelect: (effort: ModelReasoningEffort | null) => void;
	/** The shown model is not paid with Tedix credits. */
	usesOwnAi?: boolean;
}

const EFFORT_LABELS: Record<ModelReasoningEffort, string> = {
	none: "None",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Maximum",
};

/** What a workspace conversation can set: approvals, the model and how it reads. */
export function WorkspaceChatSettings({
	workspaceId,
	modelControl,
	modelLabel,
	routing,
	effort,
	client,
	state,
	draftMode,
	onDraftMode,
	disabledReason,
	unsentMessage,
	onStash,
}: {
	workspaceId: string;
	modelControl: ReactNode;
	modelLabel: string;
	routing?: ReactNode;
	effort?: ChatEffortSetting;
	client: WorkspaceChatClient | null;
	state: WorkspaceChatState;
	draftMode?: ApprovalMode;
	onDraftMode: (mode: ApprovalMode) => void;
	disabledReason: string | null;
	/** What Send would send now. */
	unsentMessage?: () => string;
	/** Sets the unsent message aside; absent while there is none. */
	onStash?: () => void;
}) {
	const composerQueryClient = useQueryClient();
	const followUp = followUpSetting.use();
	const [raisingMode, setRaisingMode] = useState(false);
	const conversationId = state.conversationId;
	const approval = state.approvalMode;
	const draft = conversationId === null && isLocalSession();
	const changeApprovalMode = (mode: ApprovalMode) => {
		if (draft) onDraftMode(mode);
		else if (conversationId) client?.setApprovalMode(conversationId, mode);
	};
	// Picking a mode above the workspace's limit raises the limit first; the
	// server refuses it for someone who may not change the workspace.
	const raiseApprovalMode = (mode: ApprovalMode) => {
		if (!client) return;
		setRaisingMode(true);
		void osApi.osWorkspaces.workspaces
			.setAgentAccess({ workspaceId, highestApprovalMode: mode })
			.then(() => {
				changeApprovalMode(mode);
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
		<ChatSettingsPopover
			modelLabel={modelLabel}
			effortAvailable={Boolean(effort)}
		>
			{modelControl}
			{(conversationId || draft) && approval && disabledReason === null ? (
				<ChatSetting label="Approval mode">
					<ApprovalModePicker
						state={
							draft && draftMode ? { ...approval, mode: draftMode } : approval
						}
						onChange={changeApprovalMode}
						onRaise={raiseApprovalMode}
						disabled={client === null || raisingMode}
					/>
				</ChatSetting>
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
				<ChatSetting
					label="Enter while the agent works"
					hint={
						<>
							{followUp === "queue"
								? "Your message waits for the running reply to finish."
								: "Your message reaches the running reply."}
							<span className="coarse:hidden">
								{" Ctrl or ⌘+Enter does the other."}
							</span>
						</>
					}
				>
					<Select
						value={followUp}
						onValueChange={(next) =>
							followUpSetting.set(next === "queue" ? "queue" : "steer")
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
				</ChatSetting>
			) : null}
			{effort && (
				<ChatSetting
					label="Effort"
					hint={
						isLocalSession()
							? "Higher effort can take longer."
							: effort.usesOwnAi
								? "Higher effort uses more of your own AI."
								: "Higher effort uses more credits."
					}
				>
					<Select
						value={effort.value ?? "default"}
						onValueChange={(next) =>
							effort.onSelect(
								effort.options.find((option) => option === next) ?? null,
							)
						}
					>
						<SelectTrigger
							aria-label="Effort"
							className="workspace-chat-meta-button"
							data-chat-effort-picker
							size="sm"
						>
							<SelectValue>
								{effort.value ? EFFORT_LABELS[effort.value] : "Default"}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="default">Default</SelectItem>
							{effort.options.map((option) => (
								<SelectItem key={option} value={option}>
									{EFFORT_LABELS[option]}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</ChatSetting>
			)}
			{routing}
			<SettingSwitch
				checked={composerFormattingSetting.use() === "on"}
				label="Format as you type"
				onChange={(on) => composerFormattingSetting.set(on ? "on" : "off")}
			/>
			<SettingSwitch
				checked={finishedStepsSetting.use() === "hidden"}
				label="Hide steps of finished replies"
				onChange={(hide) => finishedStepsSetting.set(hide ? "hidden" : "shown")}
			/>
			<div className="flex flex-wrap gap-2 empty:hidden">
				{unsentMessage ? <CopyDraftLink message={unsentMessage()} /> : null}
				{onStash ? (
					<Button
						aria-label="Stash draft"
						icon={<BookmarkSimple aria-hidden size={16} />}
						onClick={onStash}
						size="sm"
						title="Set this message aside for later"
						type="button"
						variant="outline"
					>
						Stash draft
					</Button>
				) : null}
			</div>
		</ChatSettingsPopover>
	);
}

function SettingSwitch({
	label,
	checked,
	onChange,
}: {
	label: string;
	checked: boolean;
	onChange: (checked: boolean) => void;
}) {
	const id = useId();
	return (
		<label className="flex items-center justify-between gap-3 coarse:min-h-11">
			<span className="type-tedix-label" id={id}>
				{label}
			</span>
			<Switch
				aria-labelledby={id}
				checked={checked}
				onCheckedChange={onChange}
				size="sm"
			/>
		</label>
	);
}

/** Shown while something is written that fits in a link. */
function CopyDraftLink({ message }: { message: string }) {
	const { length } = message.trim();
	if (!length || length > PROMPT_LINK_MAX) return null;
	return (
		<Button
			aria-label="Copy prompt link"
			icon={<LinkSimple aria-hidden size={16} />}
			onClick={() => copyPromptLink(message)}
			size="sm"
			title="Copy a link that opens a new chat with your unsent message filled in"
			type="button"
			variant="outline"
		>
			Copy prompt link
		</Button>
	);
}

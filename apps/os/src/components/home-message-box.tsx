import { useReloadHold } from "@/lib/background-reload";
import { isLocalSession } from "@/lib/local-inference";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import { CHAT_ATTACHMENT_MAX_COUNT } from "@tedix/api-contract/schemas/chat-attachments";
import { ownModelGoneText } from "@tedix/api-contract/schemas/model-fallback";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import { Alert } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { OWN_AI_LINK } from "@/lib/out-of-credits-links";
import { type RefObject, useRef } from "react";
import { isStoppableRunStatus } from "@/components/chat-cards";
import { chatComposerPlaceholder } from "@/components/chat-composer-options";
import { parseDirectReadCommand } from "@/components/chat-direct-read";
import { ChatModelPicker } from "@/components/chat-model-picker";
import type { FirstSendInFlight } from "@/components/chat-polling";
import { decodeChatContext } from "@/components/chat-transcript";
import { ConversationUsageRing } from "@/components/chat-usage-line";
import {
	appendVoiceTranscript,
	useComposerDictation,
} from "@/lib/use-composer-dictation";
import type { useActiveTedis, usePickableTedis } from "@/lib/use-tedi-names";
import { ChatComposerMenu } from "./chat-composer-menu";
import {
	ChatMessageBox,
	ChatSetting,
	ChatRecipientMenu,
	ChatSettingsPopover,
} from "./chat-message-box";
import { AttachFilesButton } from "./composer-attachment-bar";
import type { FillComposer, SetDraft } from "./composer-input-controls";
import type { useChatAttachments } from "./use-chat-attachments";
import type { useChatModelSelection } from "./use-chat-model-selection";
import type { useChatRunControls } from "./use-chat-run-controls";
import {
	WorkspaceChatComposerFiles,
	useWorkspaceChatFileDrop,
} from "./workspace-chat-attach";
import { WorkspaceFileUpload } from "./workspace-file-upload";

/** Connects an older Home conversation to the message box every chat uses. */
export function HomeMessageBox({
	conversationId,
	composerOnly,
	workspaceId,
	messages,
	hasContent,
	draft,
	updateDraft,
	composerRef,
	submit,
	attachmentDraft,
	send,
	runControls,
	firstSendInFlight,
	directRead,
	openDirectRead,
	activeTedis,
	pickableTedis,
	tediTargetKnown,
	selectedTediName,
	pickTedi,
	localWorkersAi,
	localAiUnavailable,
	modelSelection,
	runSet,
}: {
	conversationId: string | null;
	composerOnly: boolean;
	workspaceId: string | undefined;
	messages: readonly HomeMessage[];
	hasContent: boolean;
	draft: string;
	updateDraft: SetDraft;
	composerRef: RefObject<HTMLTextAreaElement | null>;
	submit: () => void;
	attachmentDraft: ReturnType<typeof useChatAttachments>;
	send: { isPending: boolean };
	runControls: ReturnType<typeof useChatRunControls>;
	firstSendInFlight: FirstSendInFlight | null;
	directRead: { isPending: boolean };
	openDirectRead: () => void;
	activeTedis: ReturnType<typeof useActiveTedis>;
	pickableTedis: ReturnType<typeof usePickableTedis>;
	tediTargetKnown: boolean;
	selectedTediName: string | null;
	pickTedi: (id: string | null) => void;
	localWorkersAi: boolean;
	localAiUnavailable: boolean;
	modelSelection: ReturnType<typeof useChatModelSelection>;
	runSet: HomeRunSet | undefined;
}) {
	const { attachments, preparingAttachments, addFiles } = attachmentDraft;
	const { pendingRun, steer, cancelRun, retryRun, steeringRunId } = runControls;
	const {
		selectModel,
		recentModels,
		defaultModelRef,
		modelsDevCatalog,
		resolvableModels,
		selectableModels,
		unavailableModels,
		favoriteModels,
		selectedModelRef,
		goneModelRef,
	} = modelSelection;
	const fill = useRef<FillComposer | null>(null);
	const dictation = useComposerDictation((transcript) => {
		updateDraft((text) => appendVoiceTranscript(text, transcript));
		composerRef.current?.focus();
	});
	useReloadHold(attachments.length > 0 || preparingAttachments);
	const readingDrop = useWorkspaceChatFileDrop(
		{
			onFiles: addFiles,
			onError: attachmentDraft.setAttachmentError,
			// These files already stay in the message box until it is sent.
			onAsk: addFiles,
			room: () => CHAT_ATTACHMENT_MAX_COUNT - attachments.length,
		},
		conversationId,
	);
	const sending =
		send.isPending ||
		steer.isPending ||
		cancelRun.isPending ||
		firstSendInFlight !== null;
	const recipientName = tediTargetKnown
		? (selectedTediName ?? "Home")
		: "Loading recipient…";
	const selectedModel = resolvableModels.find(
		({ ref }) => ref === selectedModelRef,
	);
	const modelGone = localWorkersAi ? null : goneModelRef;
	const modelPicker = (
		<ChatModelPicker
			models={resolvableModels}
			choices={selectableModels}
			catalog={modelsDevCatalog.data?.models}
			unavailable={unavailableModels}
			selectedRef={selectedModelRef}
			favorites={favoriteModels.favorites}
			recents={recentModels}
			defaultRef={defaultModelRef}
			onToggleFavorite={favoriteModels.toggle}
			onSelect={(ref) => {
				selectModel(ref);
				// The refusal is re-derived from the new selection;
				// the stale one must not outlive it.
				attachmentDraft.setAttachmentError(null);
			}}
		/>
	);
	return (
		<>
			{modelGone ? (
				<Alert
					variant="warning"
					role="status"
					data-own-model-gone
					title="Choose what answers this chat"
					description={
						<>
							{ownModelGoneText(modelGone)} Tedix did not switch to its own
							models.{" "}
							<Link href={OWN_AI_LINK.href} variant="prose">
								{OWN_AI_LINK.label}
							</Link>
						</>
					}
					action={modelPicker}
				/>
			) : null}
			<ChatMessageBox
				draft={draft}
				setDraft={updateDraft}
				promptHistory={() =>
					messages.flatMap(({ id, role, content }) => {
						const text = decodeChatContext(content).content.trim();
						return role === "user" && text ? [{ id, text }] : [];
					})
				}
				textarea={composerRef}
				fillRef={fill}
				// Home does not notify a person who is mentioned.
				mentions={{ tedis: pickableTedis, people: false, onPickTedi: pickTedi }}
				dictation={dictation}
				disabledReason={null}
				readOnly={sending}
				hasAttachments={attachments.length > 0}
				uploadsBusy={preparingAttachments || readingDrop}
				addFiles={addFiles}
				onSubmit={submit}
				label="Message Tedix"
				placeholder={chatComposerPlaceholder(hasContent)}
				recipient={
					activeTedis.length > 0 ? (
						<ChatRecipientMenu
							name={recipientName}
							loading={!tediTargetKnown}
							defaultLabel="Home (picks for you)"
							tedis={pickableTedis}
							onPick={pickTedi}
						/>
					) : null
				}
				settings={
					localWorkersAi ? null : (
						<ChatSettingsPopover
							modelLabel={
								selectedModel?.presentation?.displayName ??
								selectedModel?.label ??
								"Model"
							}
						>
							<ChatSetting label="Model">{modelPicker}</ChatSetting>
						</ChatSettingsPopover>
					)
				}
				usage={
					conversationId && !composerOnly && !isLocalSession() ? (
						<ConversationUsageRing
							conversationId={conversationId}
							settledRunCount={
								(runSet?.runs.length ?? 0) - (runSet?.activeRunIds.length ?? 0)
							}
						/>
					) : null
				}
				steering={steeringRunId !== null}
				stop={
					pendingRun && isStoppableRunStatus(pendingRun.status)
						? {
								runId: pendingRun.id,
								disabled: retryRun.isPending,
								onStop: () => cancelRun.mutate({ runId: pendingRun.id }),
							}
						: null
				}
				sendBlocked={
					sending ||
					directRead.isPending ||
					attachmentDraft.blockedByAttachedImage ||
					!tediTargetKnown ||
					((localAiUnavailable || modelGone !== null) &&
						!parseDirectReadCommand(draft))
				}
				tools={
					<>
						<AttachFilesButton
							disabled={preparingAttachments}
							onFiles={addFiles}
						/>
						{workspaceId ? (
							<WorkspaceFileUpload
								compact
								label="Upload to this workspace"
								workspaceId={workspaceId}
								onUploaded={(file) =>
									updateDraft(
										(text) =>
											`${text}${text ? "\n\n" : ""}Workspace file: ${file.name} (${new URL(file.url, window.location.origin).href})`,
									)
								}
							/>
						) : null}
						<ChatComposerMenu
							fill={(next) => fill.current?.(next)}
							onOpenDirectRead={openDirectRead}
						/>
					</>
				}
			>
				<WorkspaceChatComposerFiles
					// Home files travel with the message; only their local copy is read.
					workspaceId={workspaceId ?? ""}
					files={attachments.map(({ id, fileName, mimeType, file }) => ({
						outputId: id,
						title: fileName ?? file.name,
						mimeType,
						chatOnly: true,
						localFile: file,
					}))}
					uploads={[]}
					notice={attachmentDraft.composerAttachmentError}
					onRemove={attachmentDraft.removeAttachment}
					onRemoveUpload={() => undefined}
				/>
			</ChatMessageBox>
		</>
	);
}

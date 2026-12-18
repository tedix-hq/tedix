import { chatComposerPlaceholder } from "@/components/chat-composer-options";
import { localWorkersAiRouteLabel } from "@/lib/local-inference";
import { ArrowUp, Microphone, PaperclipIcon } from "@phosphor-icons/react";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import type { Dispatch, SetStateAction, RefObject } from "react";
import { enterAddsLine, isImeComposing } from "@/lib/keyboard";
import {
	appendVoiceTranscript,
	useComposerDictation,
} from "@/lib/use-composer-dictation";
import { DictationCapture } from "@/components/composer-dictation";
import { ComposerStopButton } from "@/components/composer-stop-button";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { isStoppableRunStatus } from "@/components/chat-cards";
import { WorkspaceFileUpload } from "./workspace-file-upload";
import type { useActiveTedis, usePickableTedis } from "@/lib/use-tedi-names";
import {
	ChatSkillPicker,
	ChatSkillPills,
} from "@/components/chat-skill-picker";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { ChatModelPicker } from "@/components/chat-model-picker";
import { ConversationUsageRing } from "@/components/chat-usage-line";
import { parseDirectReadCommand } from "@/components/chat-direct-read";
import type { FirstSendInFlight } from "@/components/chat-polling";
import type { ChatContext } from "@/components/chat-transcript";
import {
	ChatComposerAttachmentInput,
	ChatComposerAttachmentPreviews,
} from "./chat-composer-attachments";
import { ChatComposerMenu } from "./chat-composer-menu";
import type { useChatAttachments } from "./use-chat-attachments";
import { useChatComposerDraft } from "./use-chat-composer-draft";
import type { useChatModelSelection } from "./use-chat-model-selection";
import type { useChatRunControls } from "./use-chat-run-controls";

export function ChatThreadComposer({
	conversationId,
	composerOnly,
	workspaceId,
	context,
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
	setDirectReadOpen,
	includeContext,
	setIncludeContext,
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
	context: ChatContext | undefined;
	hasContent: boolean;
	draft: string;
	updateDraft: (value: string) => void;
	composerRef: RefObject<HTMLTextAreaElement | null>;
	submit: () => void;
	attachmentDraft: ReturnType<typeof useChatAttachments>;
	send: { isPending: boolean };
	runControls: ReturnType<typeof useChatRunControls>;
	firstSendInFlight: FirstSendInFlight | null;
	directRead: { isPending: boolean };
	setDirectReadOpen: Dispatch<SetStateAction<boolean>>;
	includeContext: boolean;
	setIncludeContext: Dispatch<SetStateAction<boolean>>;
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
	const {
		attachments,
		setAttachments,
		preparingAttachments,
		attachmentInputRef,
		setAttachmentError,
		blockedByAttachedImage,
	} = attachmentDraft;
	const { pendingRun, steer, cancelRun, retryRun, steeringRunId } = runControls;
	const {
		selectModel,
		modelsDevCatalog,
		resolvableModels,
		selectableModels,
		unavailableModels,
		favoriteModels,
		selectedModelRef,
	} = modelSelection;
	const dictation = useComposerDictation((transcript) => {
		updateDraft(appendVoiceTranscript(draft, transcript));
		composerRef.current?.focus();
	});

	const draftControls = useChatComposerDraft({
		draft,
		updateDraft,
		composerRef,
	});
	const {
		skillListboxOpen,
		skillListboxId,
		skillActiveIndex,
		skillPickerProps,
	} = draftControls;

	return (
		<form
			data-slot="chat-composer"
			className="chat-composer relative mx-auto w-full shrink-0 max-w-3xl rounded-2xl border border-kumo-hairline bg-kumo-base shadow-tedix-raised transition-shadow duration-tedix-standard focus-within:shadow-tedix-floating motion-reduce:transition-none"
			onSubmit={(event) => {
				event.preventDefault();
				if (dictation.phase !== "idle") {
					if (dictation.phase === "recording") dictation.stop();
					return;
				}
				submit();
			}}
		>
			{skillPickerProps ? <ChatSkillPicker {...skillPickerProps} /> : null}
			<ChatSkillPills
				skills={draftControls.skillPills}
				onRemove={draftControls.removeSkill}
			/>
			<ChatComposerAttachmentInput attachmentDraft={attachmentDraft} />
			{dictation.error ? (
				<div
					role="alert"
					className="flex items-center justify-between gap-3 px-4 pt-3 text-kumo-danger type-tedix-caption"
				>
					<span>{dictation.error}</span>
					<Button
						type="button"
						size="sm"
						variant="outline"
						onClick={() => void dictation.start().catch(() => undefined)}
					>
						Try again
					</Button>
				</div>
			) : null}
			<ChatComposerAttachmentPreviews
				attachments={attachments}
				setAttachments={setAttachments}
			/>
			{dictation.phase === "idle" ? (
				<Textarea
					ref={composerRef}
					aria-label="Message"
					role="combobox"
					aria-autocomplete="list"
					aria-expanded={skillListboxOpen}
					aria-controls={skillListboxOpen ? skillListboxId : undefined}
					aria-activedescendant={
						skillListboxOpen && skillActiveIndex >= 0
							? `${skillListboxId}-option-${skillActiveIndex}`
							: undefined
					}
					placeholder={chatComposerPlaceholder(hasContent)}
					value={draft}
					onValueChange={updateDraft}
					onBlur={draftControls.handleDraftBlur}
					onKeyDown={(event) => {
						// The IME guard comes first for the picker too: a candidate
						// selection is Enter/Arrow traffic that belongs to the IME,
						// never to the composer.
						if (isImeComposing(event)) return;
						if (draftControls.handleSkillPickerKey(event)) return;
						if (
							event.key === "Enter" &&
							!event.shiftKey &&
							!enterAddsLine(event)
						) {
							event.preventDefault();
							submit();
						}
					}}
					// readOnly (not disabled) while sending: a disabled control blurs
					// the composer and swallows the next Enter — focus must survive
					// the send round-trip.
					readOnly={
						send.isPending ||
						steer.isPending ||
						cancelRun.isPending ||
						firstSendInFlight !== null
					}
					autoResize
					minRows={1}
					maxRows={8}
					// The form draws the composer's border and focus state; the field
					// inside it stays borderless so the two never read as nested boxes.
					className="min-h-14 resize-none rounded-2xl border-0 bg-transparent px-4 pt-3 pb-1 shadow-none ring-0 focus:ring-0 focus-visible:ring-0"
				/>
			) : (
				<DictationCapture dictation={dictation} />
			)}
			{dictation.phase === "idle" ? (
				<div className="chat-composer-actions">
					<div className="chat-composer-context">
						{workspaceId ? (
							<WorkspaceFileUpload
								compact
								workspaceId={workspaceId}
								onUploaded={(file) =>
									updateDraft(
										`${draft}${draft ? "\n\n" : ""}Workspace file: ${file.name} (${new URL(file.url, window.location.origin).href})`,
									)
								}
							/>
						) : null}
						<ChatComposerMenu
							open={draftControls.menuOpen}
							onOpenChange={draftControls.setMenuOpen}
							draft={draft}
							updateDraft={updateDraft}
							reachableSkills={draftControls.reachableSkills}
							commands={draftControls.commands}
							onOpenSkillSearch={draftControls.openSkillSearch}
							onAttachFiles={() => attachmentInputRef.current?.click()}
							onOpenDirectRead={() => setDirectReadOpen(true)}
						/>
						{context ? (
							<Button
								type="button"
								size="sm"
								className="chat-composer-chip"
								variant={includeContext ? "outline" : "ghost"}
								aria-pressed={includeContext}
								title={context.label}
								onClick={() => setIncludeContext((value) => !value)}
								icon={<PaperclipIcon size={14} aria-hidden="true" />}
							>
								<span className="chat-composer-label">{context.label}</span>
							</Button>
						) : null}
						<Text
							as="span"
							role="label"
							className="chat-composer-hint truncate text-kumo-subtle"
						>
							Enter to send · Shift+Enter for a new line
						</Text>
					</div>
					<div className="chat-composer-submit">
						<Button
							type="button"
							size="icon-sm"
							variant="ghost"
							aria-label="Start dictation"
							disabled={send.isPending}
							onClick={() => void dictation.start().catch(() => undefined)}
							icon={<Microphone size={16} />}
						/>
						{activeTedis.length > 0 ? (
							<DropdownMenu>
								<DropdownMenuTrigger
									render={
										<Button
											type="button"
											size="sm"
											variant="ghost"
											className="chat-composer-picker"
											aria-label={
												tediTargetKnown
													? `Send to ${selectedTediName ?? "Home"}`
													: "Loading who this conversation sends to"
											}
										>
											<span className="truncate">
												{tediTargetKnown
													? (selectedTediName ?? "Home")
													: "Loading…"}
											</span>
										</Button>
									}
								/>
								<DropdownMenuContent>
									<DropdownMenuItem onClick={() => pickTedi(null)}>
										Home (picks for you)
									</DropdownMenuItem>
									{pickableTedis.map((tedi) => (
										<DropdownMenuItem
											key={tedi.id}
											onClick={() => pickTedi(tedi.id)}
										>
											{tedi.name}
										</DropdownMenuItem>
									))}
								</DropdownMenuContent>
							</DropdownMenu>
						) : null}
						{localWorkersAi ? (
							<Text
								as="span"
								role="label"
								tone="secondary"
								title="Model requests are billed to your Cloudflare account"
							>
								{localWorkersAiRouteLabel() ?? "Workers AI"}
							</Text>
						) : (
							<ChatModelPicker
								models={resolvableModels}
								choices={selectableModels}
								catalog={modelsDevCatalog.data?.models}
								unavailable={unavailableModels}
								selectedRef={selectedModelRef}
								favorites={favoriteModels.favorites}
								onToggleFavorite={favoriteModels.toggle}
								onSelect={(ref) => {
									selectModel(ref);
									// The refusal is re-derived from the new selection;
									// the stale one must not outlive it.
									setAttachmentError(null);
								}}
							/>
						)}
						{conversationId && !composerOnly ? (
							<ConversationUsageRing
								conversationId={conversationId}
								settledRunCount={
									(runSet?.runs.length ?? 0) -
									(runSet?.activeRunIds.length ?? 0)
								}
							/>
						) : null}
						{/* While a run can be stopped and nothing is typed, the send
					    slot IS Stop. Typing turns it back into the submit control,
					    which queues steering text or answers an approval. */}
						{pendingRun &&
						isStoppableRunStatus(pendingRun.status) &&
						!draft.trim() &&
						attachments.length === 0 ? (
							<ComposerStopButton
								runId={pendingRun.id}
								disabled={retryRun.isPending}
								onStop={() => cancelRun.mutate({ runId: pendingRun.id })}
							/>
						) : (
							<Button
								type="submit"
								size="icon-sm"
								aria-label={
									steeringRunId ? "Queue steering message" : "Send message"
								}
								// No spinner here: the sending bubble and the running row
								// already say the message is on its way.
								icon={<ArrowUp size={16} weight="bold" />}
								disabled={
									preparingAttachments ||
									send.isPending ||
									steer.isPending ||
									cancelRun.isPending ||
									firstSendInFlight !== null ||
									directRead.isPending ||
									blockedByAttachedImage ||
									!tediTargetKnown ||
									(localAiUnavailable && !parseDirectReadCommand(draft)) ||
									(!draft.trim() && attachments.length === 0)
								}
							/>
						)}
					</div>
				</div>
			) : null}
		</form>
	);
}

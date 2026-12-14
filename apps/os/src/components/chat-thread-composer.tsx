import {
	CHAT_CREATE_OPTIONS,
	CHAT_FORMATS,
	chatSlashCommands,
	chatComposerPlaceholder,
} from "@/components/chat-composer-options";
import { localWorkersAiRouteLabel } from "@/lib/local-inference";
import {
	ArrowUp,
	File,
	MagnifyingGlass,
	Microphone,
	Plus,
	Paperclip,
	Sparkle,
	X,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runtime";
import {
	type KeyboardEvent,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useState,
	type Dispatch,
	type SetStateAction,
	type RefObject,
} from "react";
import { enterAddsLine, isImeComposing } from "@/lib/keyboard";
import {
	appendVoiceTranscript,
	useComposerDictation,
} from "@/lib/use-composer-dictation";
import { DictationCapture } from "@/components/composer-dictation";
import { ComposerStopButton } from "@/components/composer-stop-button";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { Surface } from "@/components/kumo/surface";
import { Textarea } from "@/components/kumo/textarea";
import { isStoppableRunStatus } from "@/components/chat-cards";
import { WorkspaceFileUpload } from "./workspace-file-upload";
import type { useActiveTedis, usePickableTedis } from "@/lib/use-tedi-names";
import { osQuery } from "@/lib/os-query-options";
import {
	SKILL_CATALOG_LIMIT,
	skillCatalogQueryOptions,
} from "@/lib/query-options/skills";
import { parseSkillReferences } from "@tedix/api-contract/utils/skill-reference";
import {
	ChatSkillPicker,
	ChatSkillPills,
} from "@/components/chat-skill-picker";
import {
	type ComposerSkill,
	composerReachableSkills,
	draftPickerTrigger,
	filterComposerSkills,
	insertSkillReference,
	removeSkillReference,
} from "@/lib/chat-skill-picker";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { ChatModelPicker } from "@/components/chat-model-picker";
import { ConversationUsageRing } from "@/components/chat-usage-line";
import { parseDirectReadCommand } from "@/components/chat-direct-read";
import type { FirstSendInFlight } from "@/components/chat-polling";
import type { ChatContext } from "@/components/chat-transcript";
import type { useChatAttachments } from "./use-chat-attachments";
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
		attachmentDragActive,
		attachmentInputRef,
		setAttachmentError,
		blockedByAttachedImage,
		composerAttachmentError,
		onDragEnter,
		onDragOver,
		onDragLeave,
		onDragEnd,
		onDrop,
		onPickFiles,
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

	// --- Composer skill picker -------------------------------------------
	// Skills are governed on their own admin surface but were not invocable
	// where the operator types. A bare slash token opens a bounded picker; a
	// confirmation writes the canonical `/skill <slug>` reference into the
	// message itself, which the kernel's operator-slash parser understands.
	const [composerMenuOpen, setComposerMenuOpen] = useState(false);
	const [skillSearch, setSkillSearch] = useState<string | null>(null);
	const skillTrigger = skillSearch ?? draftPickerTrigger(draft);
	const skillListboxId = useId();
	const [skillPickerDismissed, setSkillPickerDismissed] = useState(false);
	const [skillActiveIndex, setSkillActiveIndex] = useState(-1);
	// Archived skills and improvement copies are dropped on the server; a
	// large catalog otherwise fills the bounded page with skills the picker
	// never offers, and `/` shows nothing.
	const skillCatalog = useQuery({
		...skillCatalogQueryOptions({
			limit: SKILL_CATALOG_LIMIT,
			excludeArchived: true,
			excludeImprovements: true,
		}),
		enabled:
			composerMenuOpen || (skillTrigger !== null && !skillPickerDismissed),
		// Freshness per open, never per conversation. A catalog cached for the
		// life of a thread makes a skill recorded a minute ago invisible, and a
		// cached failure reads as an empty library. staleTime 0 plus
		// gcTime 0 means every open re-reads rather than replaying a snapshot.
		staleTime: 0,
		gcTime: 0,
		retry: false,
	});
	const composerTools = useQuery({
		...osQuery.apps.listComposerCommands.queryOptions({ input: {} }),
		enabled: composerMenuOpen,
		staleTime: 0,
		gcTime: 0,
	});
	const reachableSkills = useMemo(
		() => composerReachableSkills(skillCatalog.data?.entries ?? []),
		[skillCatalog.data],
	);
	const skillMatches = useMemo(
		() =>
			skillTrigger === null
				? []
				: filterComposerSkills(reachableSkills, skillTrigger),
		[reachableSkills, skillTrigger],
	);
	const skillPickerOpen =
		skillTrigger !== null &&
		!skillPickerDismissed &&
		(skillSearch !== null ||
			skillCatalog.isPending ||
			skillCatalog.isError ||
			skillMatches.length > 0);
	const skillListboxOpen =
		skillSearch === null &&
		skillPickerOpen &&
		!skillCatalog.isPending &&
		!skillCatalog.isError;
	// Pills are a pure projection of the durable text through the shared parser,
	// so a hand-edited draft and the pill row can never disagree.
	const referencedSlugs = useMemo(() => parseSkillReferences(draft), [draft]);
	const skillTitles = useMemo(() => {
		const titles = new Map<string, string>();
		for (const skill of reachableSkills) titles.set(skill.slug, skill.title);
		return titles;
	}, [reachableSkills]);
	const skillPills = useMemo(
		() =>
			referencedSlugs.map((slug) => ({
				slug,
				title: skillTitles.get(slug) ?? slug,
			})),
		[referencedSlugs, skillTitles],
	);
	const confirmSkill = useCallback(
		(skill: ComposerSkill) => {
			updateDraft(insertSkillReference(draft, skill.slug));
			setSkillSearch(null);
			setSkillActiveIndex(-1);
			composerRef.current?.focus();
		},
		[draft, updateDraft],
	);
	const handleSkillPickerKey = (event: KeyboardEvent) => {
		if (isImeComposing(event)) return false;
		if (skillPickerOpen && skillMatches.length > 0) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				setSkillActiveIndex((index) => {
					const step = event.key === "ArrowDown" ? 1 : -1;
					const next = index + step;
					if (next < 0) return skillMatches.length - 1;
					return next >= skillMatches.length ? 0 : next;
				});
				return true;
			}
			// Enter confirms only from a row the operator explicitly
			// highlighted. Typing `/anything` and pressing Enter is
			// still a plain send — the picker never swallows a message.
			if (event.key === "Enter" && !event.shiftKey) {
				const highlighted = skillMatches[skillActiveIndex];
				if (highlighted) {
					event.preventDefault();
					confirmSkill(highlighted);
					return true;
				}
			}
		}
		if (skillPickerOpen && event.key === "Escape") {
			event.preventDefault();
			setSkillSearch(null);
			setSkillPickerDismissed(true);
			composerRef.current?.focus();
			return true;
		}
		if (skillSearch !== null && event.key === "Enter") {
			event.preventDefault();
			return true;
		}
		return false;
	};

	// A new trigger is a new list: a stale highlight would confirm a row the
	// operator can no longer see.
	useEffect(() => {
		setSkillActiveIndex(-1);
		if (skillTrigger === null) setSkillPickerDismissed(false);
	}, [skillTrigger]);
	return (
		<form
			data-slot="chat-composer"
			className="chat-composer relative mx-auto w-full shrink-0 max-w-3xl rounded-2xl border border-kumo-hairline bg-kumo-base shadow-tedix-raised transition-shadow duration-tedix-standard focus-within:shadow-tedix-floating motion-reduce:transition-none"
			onDragEnter={onDragEnter}
			onDragOver={onDragOver}
			onDragLeave={onDragLeave}
			onDragEnd={onDragEnd}
			onDrop={onDrop}
			onSubmit={(event) => {
				event.preventDefault();
				if (dictation.phase !== "idle") {
					if (dictation.phase === "recording") dictation.stop();
					return;
				}
				submit();
			}}
		>
			{skillPickerOpen ? (
				<ChatSkillPicker
					activeIndex={skillActiveIndex}
					anchorRef={composerRef}
					error={skillCatalog.isError}
					listboxId={skillListboxId}
					loading={skillCatalog.isPending}
					onDismiss={() => {
						setSkillPickerDismissed(true);
						setSkillSearch(null);
					}}
					onRetry={() => void skillCatalog.refetch()}
					onSelect={confirmSkill}
					search={
						skillSearch === null
							? undefined
							: {
									value: skillSearch,
									onValueChange: setSkillSearch,
									onKeyDown: handleSkillPickerKey,
								}
					}
					skills={skillMatches}
				/>
			) : null}
			<ChatSkillPills
				skills={skillPills}
				onRemove={(slug) => {
					updateDraft(removeSkillReference(draft, slug));
					composerRef.current?.focus();
				}}
			/>
			{attachmentDragActive ? (
				<Surface
					data-slot="attachment-dropzone"
					role="status"
					className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-2xl border-2 border-dashed border-kumo-brand p-4"
				>
					<Text role="body" className="m-0 flex items-center gap-2">
						<Paperclip size={20} aria-hidden="true" />
						{preparingAttachments
							? "Preparing attachments…"
							: attachments.length >= 5
								? "Messages are limited to 5 attachments"
								: "Drop files to attach"}
					</Text>
				</Surface>
			) : null}
			<input
				ref={attachmentInputRef}
				type="file"
				className="hidden"
				aria-label="Attach files"
				disabled={preparingAttachments}
				multiple
				onChange={onPickFiles}
			/>
			{composerAttachmentError ? (
				<p
					data-slot="attachment-error"
					role="alert"
					className="m-0 px-4 pt-3 text-kumo-danger type-tedix-caption"
				>
					{composerAttachmentError}
				</p>
			) : null}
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
			{attachments.length > 0 ? (
				<div className="flex flex-wrap gap-2 px-3 pt-3">
					{attachments.map((attachment) => (
						<div
							key={`${attachment.fileName}:${attachment.size}`}
							className="relative flex items-center gap-2 rounded-lg border border-kumo-line bg-kumo-tint px-2 py-1"
						>
							{attachment.previewUrl ? (
								<img
									src={attachment.previewUrl}
									alt=""
									className="size-8 rounded object-cover"
								/>
							) : (
								<File size={14} />
							)}
							<Text as="span" role="label" className="max-w-36 truncate">
								{attachment.fileName}
							</Text>
							<Button
								type="button"
								size="icon-sm"
								variant="ghost"
								aria-label={`Remove ${attachment.fileName}`}
								onClick={() =>
									setAttachments((items) =>
										items.filter((item) => item !== attachment),
									)
								}
								icon={<X size={12} />}
							/>
						</div>
					))}
				</div>
			) : null}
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
					onBlur={(event) => {
						if (
							skillSearch === null &&
							skillPickerOpen &&
							event.relatedTarget instanceof Element &&
							!event.relatedTarget.closest('[data-slot="skill-picker"]')
						) {
							setSkillPickerDismissed(true);
						}
					}}
					onKeyDown={(event) => {
						// The IME guard comes first for the picker too: a candidate
						// selection is Enter/Arrow traffic that belongs to the IME,
						// never to the composer.
						if (isImeComposing(event)) return;
						if (handleSkillPickerKey(event)) return;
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
						<DropdownMenu
							open={composerMenuOpen}
							onOpenChange={setComposerMenuOpen}
						>
							<DropdownMenuTrigger
								render={
									<Button
										type="button"
										size="icon-sm"
										variant="ghost"
										aria-label="Composer options"
										icon={<Plus size={16} />}
									/>
								}
							/>
							<DropdownMenuContent
								align="start"
								className="w-[360px] max-w-[calc(100vw-16px)]"
							>
								<DropdownMenuGroup>
									<DropdownMenuLabel>Add</DropdownMenuLabel>
									<DropdownMenuItem
										onClick={() => attachmentInputRef.current?.click()}
									>
										<Paperclip size={18} aria-hidden="true" />
										<span className="min-w-0 whitespace-normal">
											Attach files
										</span>
									</DropdownMenuItem>
									<DropdownMenuItem onClick={() => setDirectReadOpen(true)}>
										<MagnifyingGlass size={18} aria-hidden="true" />
										<span className="min-w-0 whitespace-normal">
											Read from connected app
										</span>
									</DropdownMenuItem>
								</DropdownMenuGroup>
								<DropdownMenuSeparator />
								<DropdownMenuGroup>
									<DropdownMenuLabel>Commands</DropdownMenuLabel>
									{reachableSkills.length > 0 ? (
										<DropdownMenuItem
											onClick={() => {
												setSkillPickerDismissed(false);
												setSkillActiveIndex(-1);
												setSkillSearch("");
											}}
										>
											<Sparkle size={18} aria-hidden="true" />
											<span className="min-w-0 whitespace-normal">
												Use a skill…
											</span>
										</DropdownMenuItem>
									) : null}
									{chatSlashCommands(
										reachableSkills,
										composerTools.data?.commands ?? [],
									).map((item) => (
										<DropdownMenuItem
											key={item.command}
											onClick={() =>
												updateDraft(`${item.instruction}\n\n${draft}`.trim())
											}
										>
											<item.icon size={18} aria-hidden="true" />
											<span className="min-w-0 text-left">
												<span className="block">{item.command}</span>
												<span className="block whitespace-normal break-words type-tedix-caption text-kumo-subtle">
													{item.description}
												</span>
											</span>
										</DropdownMenuItem>
									))}
								</DropdownMenuGroup>
								<DropdownMenuSeparator />
								<DropdownMenuGroup>
									<DropdownMenuLabel>Create</DropdownMenuLabel>
									{CHAT_FORMATS.map((format) => {
										const option = CHAT_CREATE_OPTIONS[format];
										return (
											<DropdownMenuItem
												key={format}
												onClick={() =>
													updateDraft(
														`${draft}${draft ? "\n\n" : ""}Create a ${format} output for this request.`,
													)
												}
											>
												<option.icon size={18} aria-hidden="true" />
												<span className="min-w-0 text-left">
													<span className="block">Create {format}</span>
													<span className="block whitespace-normal break-words type-tedix-caption text-kumo-subtle">
														{option.description}
													</span>
												</span>
											</DropdownMenuItem>
										);
									})}
								</DropdownMenuGroup>
							</DropdownMenuContent>
						</DropdownMenu>
						{context ? (
							<Button
								type="button"
								size="sm"
								className="chat-composer-chip"
								variant={includeContext ? "outline" : "ghost"}
								aria-pressed={includeContext}
								title={context.label}
								onClick={() => setIncludeContext((value) => !value)}
								icon={<Paperclip size={14} aria-hidden="true" />}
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

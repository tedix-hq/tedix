import "./chat-tedi-thread.css";
import { useQuery } from "@tanstack/react-query";
import { mayPickWorkspaceTedi } from "@tedix/api-contract/utils/workspace-guest-tedi";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { chatComposerPlaceholder } from "@/components/chat-composer-options";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	ChatRecipientMenu,
	ChatSetting,
	WORKSPACE_AGENT_HINT,
} from "./chat-message-box";
import {
	NoPersonBrowserChat,
	PersonBrowserChat,
	PersonBrowserWorkspace,
} from "@/components/person-browser-tabs";
import { ChatWorkspacePicker } from "@/components/chat-workspace-picker";
import { WorkspaceChat } from "@/components/workspace-chat";
import { SAMPLE_BUDGET_STARTER } from "@/components/workspace-chat-thread";
import { openChatImport } from "@/lib/chat-import-store";
import { isTediId, tediDetailQueryOptions } from "@/lib/query-options/tedis";
import {
	workspaceDetailQueryOptions,
	workspacePresenceQueryOptions,
} from "@/lib/query-options/workspaces";
import { useChatTediPreference } from "@/lib/use-chat-model-preference";
import { usePickableTedis, useTediName } from "@/lib/use-tedi-names";
import {
	isConversationListLoading,
	useWorkspaceChat,
} from "@/lib/use-workspace-chat";
import { useWorkspaceUnread } from "@/lib/workspace-unread";
import { localChatOffHint } from "@/lib/local-inference";
import type { CaughtUpChat } from "./use-workspace-chat-scroll";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { CarriedAnswer } from "@/lib/carried-answer";
import type { StartSideChat } from "./start-side-chat-button";
import { germanCopy } from "@/shared/os-copy-de";

const ChatMoveDialog = lazy(async () => ({
	default: (await import("@/components/chat-move-dialog")).ChatMoveDialog,
}));

/**
 * A /chat conversation on the workspace path: the workspace chat of the
 * person's private workspace, so the reply streams over one open connection
 * with its steps, approvals, queued messages, stop and run cards. A picked
 * tedi answers every message; with none picked the workspace's own answerer
 * replies.
 */
/** What an empty chat offers to ask, away from any one workspace. */
const chatStarters = () => [
	{
		label: germanCopy("Plan my week", "Meine Woche planen"),
		text: germanCopy("Plan my week: ", "Plane meine Woche: "),
	},
	{
		label: germanCopy("Draft an email…", "E-Mail entwerfen …"),
		text: germanCopy("Draft an email to ", "Entwirf eine E-Mail an "),
	},
	SAMPLE_BUDGET_STARTER,
	{
		label: germanCopy(
			"Import from ChatGPT or Claude",
			"Aus ChatGPT oder Claude importieren",
		),
		text: "",
		run: openChatImport,
	},
];

const NEW_SKILL_PROMPT =
	"Save a draft skill with a script for this task so I can use Test run in Skills. Keep it turned off, leave it unscheduled, and link me to the saved skill. Ask me if you need more details.\n\n";

export function ChatTediThread({
	workspaceId,
	defaultWorkspace,
	draftScope,
	autoFocusComposer,
	visible,
	onChooseWorkspace,
	conversationId,
	searchMessageId,
	briefRecipient,
	onOpenList,
	onLeftDeletedChat,
	onStartSideChat,
	onCarryAnswer,
	carried,
	draftSkill,
	prompt,
	onFreshChat,
	onSelectConversation,
	onDirectReadCreated,
	onConversationCreated,
	onConversations,
}: {
	workspaceId: string;
	/** Keeps a new chat's draft apart from the one on the workspace page. */
	draftScope: string;
	autoFocusComposer: boolean;
	visible: boolean;
	defaultWorkspace: {
		id: string;
		name: string;
		ownerUserId: string | null;
	} | null;
	onChooseWorkspace: (workspaceId: string) => void;
	/** The workspace's own conversation id; null before the first message. */
	conversationId: string | null;
	searchMessageId?: string;
	briefRecipient?: { tediId: string | null | undefined; fromProfile?: true };
	onOpenList: () => void;
	onLeftDeletedChat: () => void;
	onStartSideChat?: StartSideChat;
	onCarryAnswer?: (answer: CarriedAnswer) => void;
	/** This new chat's draft quotes an answer; it stays apart from other drafts. */
	carried?: { draftScope: string; onBack: () => void };
	draftSkill?: true;
	/** A prompt link's message; its draft stays apart from other drafts. */
	prompt?: string;
	onFreshChat: (tediId: string | null | undefined) => void;
	onSelectConversation: (conversationId: string | null) => void;
	onDirectReadCreated?: (id: string) => void;
	onConversationCreated: (conversationId: string) => void;
	onConversations: (conversations: readonly ConversationSummary[]) => void;
}) {
	const tedis = usePickableTedis(defaultWorkspace?.ownerUserId ?? undefined);
	const preference = useChatTediPreference();
	const [caughtUp, setCaughtUp] = useState<CaughtUpChat | null>(null);
	const [movingConversationId, setMovingConversationId] = useState<
		string | null
	>(null);
	if (movingConversationId && movingConversationId !== conversationId) {
		setMovingConversationId(null);
	}
	const { firstUnread } = useWorkspaceUnread(workspaceId, {
		enabled: conversationId !== null,
		viewing: {
			conversationId: visible ? conversationId : null,
			chatCaughtUp:
				caughtUp?.workspaceId === workspaceId &&
				caughtUp.conversationId === conversationId,
		},
	});
	const [selection, setSelection] = useState<{
		conversationId: string | null;
		tediId: string | null;
	} | null>(null);
	const picked =
		selection?.conversationId === conversationId ? selection : null;
	if (selection && !picked) setSelection(null);
	const [conversations, setConversations] = useState<
		readonly ConversationSummary[]
	>([]);
	const conversation = conversations.find((row) => row.id === conversationId);
	const useDraftDefault =
		!picked &&
		conversationId === null &&
		!briefRecipient &&
		preference.settled &&
		preference.value === undefined;
	const useSavedDefault =
		!picked && !!conversation && conversation.tediId == null;
	const workspace = useQuery({
		...workspaceDetailQueryOptions(workspaceId),
		staleTime: 60_000,
	});
	const defaultTediId = workspace.data?.workspace.defaultTediId;
	const candidateId = picked
		? null
		: useDraftDefault
			? defaultTediId
			: briefRecipient?.tediId;
	const checkTedi = isTediId(candidateId);
	const candidate = useQuery({
		...tediDetailQueryOptions(candidateId ?? ""),
		enabled: checkTedi,
		...(useDraftDefault ? { staleTime: 60_000 } : {}),
	});
	const checkOwner = checkTedi && candidate.data?.scope === "personal";
	const presence = useQuery({
		...workspacePresenceQueryOptions(workspaceId),
		enabled: checkOwner,
	});
	const checkingRecipient =
		(checkTedi &&
			(candidate.isPending || (!!briefRecipient && candidate.isFetching))) ||
		(checkOwner &&
			(presence.isPending || (!!briefRecipient && presence.isFetching)));
	const checkedRecipient = checkingRecipient
		? undefined
		: checkTedi &&
			  candidate.isSuccess &&
			  (!useDraftDefault || !!candidate.data.isolateAgentId) &&
			  mayPickWorkspaceTedi(candidate.data, presence.data?.userId)
			? candidateId
			: null;
	const recipientUnavailable =
		!picked &&
		briefRecipient !== undefined &&
		briefRecipient.tediId !== null &&
		checkedRecipient === null;
	const draftRecipient = briefRecipient ? checkedRecipient : preference.value;
	const savedRecipient = conversationId ? conversation?.tediId : draftRecipient;
	const tediId = picked ? picked.tediId : savedRecipient;
	const displayedTediId = useSavedDefault
		? defaultTediId
		: useDraftDefault
			? checkedRecipient
			: tediId;
	const explicitRecipient = picked
		? picked.tediId
		: conversationId
			? undefined
			: draftRecipient;
	// With no explicit answerer the server applies the current workspace default
	// and can fall back if it becomes unavailable before the turn starts.
	const useWorkspaceAgent =
		explicitRecipient === null ||
		(useDraftDefault && checkedRecipient === null);
	const loadingRecipient =
		!picked &&
		(conversationId
			? !conversation || (useSavedDefault && workspace.isPending)
			: briefRecipient
				? checkingRecipient
				: !preference.settled ||
					(useDraftDefault && (workspace.isPending || checkingRecipient)));
	const pick = (id: string | null) => {
		setSelection({ conversationId, tediId: id });
		preference.save(id);
	};
	const reportConversations = useCallback(
		(conversations: readonly ConversationSummary[]) => {
			setConversations(conversations);
			onConversations(conversations);
		},
		[onConversations],
	);
	const name =
		useTediName(displayedTediId ?? null) ??
		(displayedTediId === candidate.data?.id
			? (candidate.data?.displayName ?? candidate.data?.name)
			: undefined) ??
		(displayedTediId
			? "Tedi"
			: loadingRecipient
				? germanCopy("Loading recipient…", "Empfänger wird geladen …")
				: germanCopy("Workspace agent", "Arbeitsbereichsagent"));
	if (briefRecipient?.fromProfile && recipientUnavailable) {
		return (
			<Alert
				className="workspace-chat-notice"
				role="status"
				variant="warning"
				description={germanCopy(
					"This tedi is unavailable for chat.",
					"Dieser Tedi ist im Chat nicht verfügbar.",
				)}
			/>
		);
	}
	const chatOff = localChatOffHint();
	return (
		<div
			className="chat-tedi-thread"
			data-new-chat={conversationId === null ? "" : undefined}
			data-testid="chat-tedi-thread"
		>
			{visible ? <PersonBrowserWorkspace workspaceId={workspaceId} /> : null}
			{visible && conversationId !== null && displayedTediId ? (
				<PersonBrowserChat
					workspaceId={workspaceId}
					conversationId={conversationId}
					tediId={displayedTediId}
				/>
			) : visible && (conversationId === null || !loadingRecipient) ? (
				<NoPersonBrowserChat />
			) : null}
			{carried && (
				<Alert
					className="workspace-chat-notice"
					role="status"
					variant="info"
					description={germanCopy(
						"This draft quotes an answer from another chat. Nothing is sent until you press Send. If you go back, the draft is kept with that answer.",
						"Dieser Entwurf zitiert eine Antwort aus einem anderen Chat. Erst wenn du auf „Senden“ klickst, wird die Nachricht gesendet. Wenn du zurückgehst, bleibt der Entwurf bei der Antwort erhalten.",
					)}
					action={
						<Button onClick={carried.onBack} size="sm" variant="outline">
							{germanCopy(
								"Back to source chat",
								"Zurück zum ursprünglichen Chat",
							)}
						</Button>
					}
				/>
			)}
			{recipientUnavailable && (
				<Alert
					className="workspace-chat-notice"
					role="status"
					variant="warning"
					description={germanCopy(
						"The previous tedi is unavailable. This chat will use the Workspace agent unless you choose another tedi.",
						"Der bisherige Tedi ist nicht verfügbar. Der Arbeitsbereichsagent übernimmt, sofern du keinen anderen Tedi auswählst.",
					)}
				/>
			)}
			<WorkspaceChat
				workspaceId={workspaceId}
				conversationId={conversationId}
				searchMessageId={searchMessageId}
				listOpen={false}
				onOpenList={onOpenList}
				onLeftDeletedChat={onLeftDeletedChat}
				onStartSideChat={onStartSideChat}
				onCarryAnswer={
					onCarryAnswer &&
					((answer) =>
						onCarryAnswer(
							answer.tediId === undefined
								? { ...answer, tediId: displayedTediId }
								: answer,
						))
				}
				onFreshChat={() => onFreshChat(tediId)}
				onSelectConversation={onSelectConversation}
				onDirectReadCreated={
					conversationId === null && defaultWorkspace?.id === workspaceId
						? onDirectReadCreated
						: undefined
				}
				onConversationCreated={(id) => {
					if (picked) setSelection({ ...picked, conversationId: id });
					onConversationCreated(id);
				}}
				onConversations={reportConversations}
				autoFocusComposer={autoFocusComposer}
				firstUnread={firstUnread}
				onCaughtUp={setCaughtUp}
				embedded
				tediId={explicitRecipient ?? null}
				useWorkspaceAgent={useWorkspaceAgent}
				loadingRecipient={!conversationId && loadingRecipient}
				modelDefault="personChat"
				placeholder={chatComposerPlaceholder(conversationId !== null)}
				emptyText={
					draftSkill
						? germanCopy(
								"Pick a tedi and describe the task you want it to repeat.",
								"Wähle einen Tedi und beschreibe die Aufgabe, die er wiederholen soll.",
							)
						: (chatOff ??
							germanCopy(
								"Ask a question, or ask for a doc, sheet, deck or app.",
								"Stelle eine Frage oder bitte um ein Dokument, eine Tabelle, eine Präsentation oder eine App.",
							))
				}
				// Outside a workspace: nothing here is "this workspace".
				starters={draftSkill || chatOff ? [] : chatStarters()}
				composerLabel={germanCopy("Message Tedix", "Nachricht an Tedix")}
				newDraftScope={
					draftSkill
						? `${draftScope}:new-skill`
						: prompt
							? `${draftScope}:prompt:${prompt}`
							: (carried?.draftScope ?? draftScope)
				}
				initialDraft={draftSkill ? NEW_SKILL_PROMPT : prompt}
				isolateNewDraftFiles
				composerSlot={(canChooseWorkspace) => {
					const workspaceIsDefault = workspaceId === defaultWorkspace?.id;
					const recipientIsOverride =
						!loadingRecipient &&
						!useDraftDefault &&
						!useSavedDefault &&
						(displayedTediId ?? null) !== (defaultTediId ?? null);
					const workspacePicker = (
						<ChatWorkspacePicker
							workspaceId={workspaceId}
							conversationId={conversationId}
							// A quoted answer stays in the private workspace.
							defaultWorkspace={carried ? null : defaultWorkspace}
							onChooseWorkspace={onChooseWorkspace}
							onMove={() => setMovingConversationId(conversationId)}
							canChooseWorkspace={canChooseWorkspace}
						/>
					);
					const recipientPicker = (
						<ChatRecipientMenu
							name={name}
							loading={loadingRecipient}
							defaultLabel={germanCopy(
								"Workspace agent",
								"Arbeitsbereichsagent",
							)}
							defaultHint={germanCopy(
								WORKSPACE_AGENT_HINT,
								"Der allgemeine Agent für beliebige Fragen",
							)}
							tedis={tedis}
							onPick={pick}
						/>
					);
					return {
						chips: (
							<>
								{!workspaceIsDefault && workspacePicker}
								{recipientIsOverride && recipientPicker}
							</>
						),
						settings: (
							<>
								{workspaceIsDefault && (
									<ChatSetting
										label={germanCopy("Workspace", "Arbeitsbereich")}
									>
										{workspacePicker}
									</ChatSetting>
								)}
								{!recipientIsOverride && (
									<ChatSetting label={germanCopy("Recipient", "Empfänger")}>
										{recipientPicker}
									</ChatSetting>
								)}
							</>
						),
					};
				}}
			/>
			{conversationId && movingConversationId === conversationId && (
				<Suspense fallback={null}>
					<ChatMoveDialog
						workspaceId={workspaceId}
						conversationId={conversationId}
						onClose={() => setMovingConversationId(null)}
					/>
				</Suspense>
			)}
		</div>
	);
}

/**
 * Keeps the /chat list's rows for these chats current while none of them is
 * open: one quiet connection that follows no conversation.
 */
export function ChatTediListFeed({
	workspaceId,
	onConversations,
}: {
	workspaceId: string;
	onConversations: (conversations: readonly ConversationSummary[]) => void;
}) {
	const { snapshot } = useWorkspaceChat(workspaceId, null);
	const { conversations } = snapshot.state;
	const loading = isConversationListLoading(snapshot);
	useEffect(() => {
		if (!loading) onConversations(conversations);
	}, [loading, onConversations, conversations]);
	return null;
}

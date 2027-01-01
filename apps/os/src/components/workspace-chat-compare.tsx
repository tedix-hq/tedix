import { germanCopy } from "@/shared/os-copy-de";
import { Stop } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ChatMarkdown } from "@/components/chat-markdown";
import type { ChatComparePair, ChatCompareSide } from "@/lib/chat-compare";
import { useWorkspaceChat } from "@/lib/use-workspace-chat";
import type {
	WorkspaceChatClient,
	createWorkspaceChatClient,
} from "@/lib/workspace-chat-client";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { shortModelName } from "./workspace-chat-meta";

const working = (turn: ChatTurn | undefined) =>
	!turn || turn.status === "running" || turn.status === "retrying";

function Answer({
	name,
	turn,
	gone,
	onKeep,
}: {
	name: string;
	turn: ChatTurn | undefined;
	/** Its chat was deleted. */
	gone: boolean;
	onKeep?: () => void;
}) {
	const step = turn?.steps.at(-1);
	return (
		<section
			aria-label={germanCopy(`Answer from ${name}`, `Antwort von ${name}`)}
			className="flex min-w-0 flex-col gap-2 rounded-lg border border-kumo-line p-3"
			data-testid="chat-compare-answer"
		>
			<Text as="h3" role="label" className="m-0">
				{name}
			</Text>
			{gone ? (
				<Text role="caption" tone="secondary">
					{germanCopy("This chat was deleted.", "Dieser Chat wurde gelöscht.")}
				</Text>
			) : working(turn) ? (
				<Text role="caption" tone="secondary" aria-live="polite">
					{turn
						? `${step?.label ?? germanCopy("Working", "Arbeitet")}…`
						: germanCopy("Starting…", "Startet …")}
				</Text>
			) : null}
			{turn?.reply ? (
				<div className="min-w-0 wrap-anywhere">
					<ChatMarkdown content={turn.reply} preserveLineBreaks />
				</div>
			) : null}
			{turn?.status === "error" ? (
				<Text role="label" tone="error">
					{turn.error ??
						germanCopy(
							"This answer did not finish.",
							"Diese Antwort wurde nicht fertig.",
						)}
				</Text>
			) : null}
			{turn?.status === "cancelled" ? (
				<Text role="caption" tone="secondary">
					{germanCopy("Stopped.", "Gestoppt.")}
				</Text>
			) : null}
			{onKeep ? (
				<Button
					className="mt-auto self-start"
					disabled={working(turn)}
					onClick={onKeep}
					size="sm"
					variant="outline"
				>
					{germanCopy("Keep this answer", "Diese Antwort behalten")}
				</Button>
			) : null}
		</section>
	);
}

/** Both answers to one question, until the person keeps one. */
export function ChatCompare({
	workspaceId,
	pair,
	conversationId,
	turns,
	client,
	models,
	createClient,
	onKeep,
}: {
	workspaceId: string;
	pair: ChatComparePair;
	/** The side this pane already follows. */
	conversationId: string;
	turns: readonly ChatTurn[];
	client: WorkspaceChatClient | null;
	models: readonly { id: string; label: string }[];
	createClient?: typeof createWorkspaceChatClient;
	/** Absent for a person who can only read. */
	onKeep?: (conversationId: string) => void;
}) {
	const otherSide = pair.sides.find(
		(side) => side.conversationId !== conversationId,
	)!;
	const other = useWorkspaceChat(
		workspaceId,
		otherSide.conversationId,
		createClient,
	);
	const read = (side: ChatCompareSide) => {
		const mine = side.conversationId === conversationId;
		const turn = (mine ? turns : other.snapshot.state.turns).find(
			(item) => item.turnId === side.turnId,
		);
		const chat = mine ? client : other.client;
		const label = models.find(({ id }) => id === side.modelId)?.label;
		return {
			...side,
			turn,
			chat,
			gone:
				!mine &&
				other.snapshot.state.lastError?.code === "conversation_deleted",
			name: shortModelName(label ?? side.modelId),
		};
	};
	const sides = pair.sides.map(read);
	const running = sides.filter(
		({ turn }) =>
			turn && (turn.status === "running" || turn.status === "retrying"),
	);
	const question = sides.find(({ turn }) => turn)?.turn?.text;
	return (
		<div
			className="@container flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3"
			data-testid="chat-compare"
		>
			{question ? (
				<Text
					as="p"
					role="body"
					className="m-0 whitespace-pre-wrap wrap-anywhere"
				>
					{question}
				</Text>
			) : null}
			<div className="grid gap-3 @xl:grid-cols-2">
				{sides.map((side) => (
					<Answer
						key={side.conversationId}
						name={side.name}
						turn={side.turn}
						gone={side.gone}
						onKeep={onKeep && (() => onKeep(side.conversationId))}
					/>
				))}
			</div>
			<div className="flex flex-wrap items-center gap-3">
				{onKeep && running.length ? (
					<Button
						icon={<Stop aria-hidden />}
						onClick={() => {
							for (const { chat, turnId } of running) chat?.cancelTurn(turnId);
						}}
						size="sm"
						variant="outline"
					>
						{germanCopy("Stop", "Stoppen")}
					</Button>
				) : null}
				<Text role="caption" tone="secondary">
					{germanCopy(
						"Keep one to continue. The other stays in your chats.",
						"Behalte eine, um weiterzumachen. Die andere bleibt in deinen Chats.",
					)}
				</Text>
			</div>
		</div>
	);
}

/** In either chat afterwards: the way to the other answer. */
export function ChatCompareNote({
	pair,
	conversationId,
	onOpen,
}: {
	pair: ChatComparePair;
	conversationId: string;
	onOpen: (conversationId: string) => void;
}) {
	const other = pair.sides.find(
		(side) => side.conversationId !== conversationId,
	)!;
	const keptHere = !pair.kept || pair.kept === conversationId;
	return (
		<div className="flex flex-wrap items-center gap-2 px-3" role="note">
			<Text role="caption" tone="secondary">
				{keptHere
					? germanCopy(
							"This question also went to a second model.",
							"Diese Frage ging auch an ein zweites Modell.",
						)
					: germanCopy(
							"You kept the other answer.",
							"Du hast die andere Antwort behalten.",
						)}
			</Text>
			<Button
				onClick={() => onOpen(other.conversationId)}
				size="xs"
				variant="ghost"
			>
				{keptHere
					? germanCopy("Read the other answer", "Andere Antwort lesen")
					: germanCopy("Open the kept chat", "Behaltenen Chat öffnen")}
			</Button>
		</div>
	);
}

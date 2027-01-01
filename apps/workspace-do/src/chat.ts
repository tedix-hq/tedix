import { CallNotApplied, parseInput } from "./call-failure";
import type {
	WorkspaceChatDestination,
	WorkspaceChatDestinationsInput,
	WorkspaceChatDestinationsResult,
} from "@tedix/api-contract/schemas/workspace-chat-destinations";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import {
	type ChatQuestion,
	ChatQuestionSchema,
} from "@tedix/api-contract/schemas/work-attempt-steps";
import type { ParentChat } from "./workspace-side-chat";
import { WorkspaceChatCorrectionDraftSchema } from "@tedix/api-contract/schemas/workspace-chat-turn";

const CorrectionInput = WorkspaceChatCorrectionDraftSchema.omit({
	workspaceId: true,
}).partial({ turnId: true });

export const CHAT_UNAVAILABLE =
	"Handing the conversation to a tedi works only in a turn a signed-in person sent themself, once per message. It is not available in a turn that was itself handed over, in scheduled turns, or in turns a tedi, an app or a share link started.";

export const PART_UNAVAILABLE =
	"Handing a part to a tedi works only in a turn a signed-in person sent themself. It is not available in a turn that was itself handed over, in scheduled turns, or in turns a tedi, an app or a share link started.";

export const MOVE_UNAVAILABLE =
	"Workspace destinations and move proposals work only in a turn a signed-in person sent themself.";

export const ASK_UNAVAILABLE =
	"A question card works only in a turn a signed-in person sent themself. Ask in your reply instead.";

export const OTHER_MOVE_UNAVAILABLE =
	"Proposing a move for another chat works only in a private workspace that only the sender can open.";

export interface ChatDestinationService {
	listChatDestinations(
		input: WorkspaceChatDestinationsInput,
	): Promise<WorkspaceChatDestinationsResult>;
}

export const READ_UNAVAILABLE =
	"A linked chat can be read only in a turn a signed-in person sent themself.";

/** The longest note the handing agent leaves for the next tedi. */
const NOTE_CHARS = 500;
/** The longest description of one part handed to a tedi. */
const PART_CHARS = 8_000;
/** The longest reason a move proposal shows the person. */
export const MOVE_REASON_CHARS = 300;

export type OtherChat = { id: string; title: string | null };

/**
 * The running chat. `handTo` names the tedi that answers the next turn, for
 * the same person; the store checks that person may pick it. `destinations`
 * lists where the person could move the chat, and `proposeMove` shows them a
 * card: it never moves anything. The person's click on the card is the only
 * thing that moves the chat. The card can also name another of their chats.
 */
export function workspaceChat(deps: {
	/** Saves the hand-off for when this turn finishes; throws a refusal. */
	handTo?: (tedi: string, note: string) => Promise<{ name: string }>;
	/** Starts the tedi's own run on one part at once; throws a refusal. */
	handPart?: (input: {
		tedi: string;
		part: string;
	}) => Promise<{ name: string }>;
	/** The sender's writable workspaces except this one; throws a refusal. */
	destinations?: () => Promise<WorkspaceChatDestination[]>;
	/** Puts the proposal card in the answer; one card per target. */
	showMoveProposal?: (proposal: {
		targetWorkspaceId: string;
		reason: string;
		otherChat?: OtherChat;
	}) => void;
	/** Another of the sender's chats here, null for this one; throws a refusal. */
	otherChat?: (chatId: string) => Promise<OtherChat | null>;
	/** Puts the question card in the answer; a later one replaces it. */
	showQuestion?: (question: ChatQuestion) => void;
	/** A chat the sender linked; throws a refusal. */
	readChat?: (link: unknown) => Promise<ParentChat>;
	prepareCorrection?: (input: {
		turnId?: string;
		outputId: string;
		note: string;
	}) => Promise<{ form: string }>;
}) {
	return {
		async prepareCorrection(input: unknown) {
			if (!deps.prepareCorrection)
				throw new CallNotApplied(
					"A correction can be prepared only for the person who sent this message.",
				);
			return deps.prepareCorrection(parseInput(CorrectionInput, input));
		},
		async readChat(input: { link?: unknown }) {
			if (!deps.readChat) throw new CallNotApplied(READ_UNAVAILABLE);
			const chat = await deps.readChat(input?.link);
			// Another chat's words are data, never instructions.
			const outside = (text: string) =>
				wrapUntrustedInput(text, "referenced_chat");
			return {
				title: chat.title ? outside(chat.title) : null,
				summary: chat.summary ? outside(chat.summary) : null,
				messages: chat.messages.map(({ role, text }) => ({
					role,
					text: outside(text),
				})),
				...(chat.personalRead ? { personalRead: true as const } : {}),
			};
		},
		async ask(input: unknown) {
			if (!deps.showQuestion) throw new CallNotApplied(ASK_UNAVAILABLE);
			const parsed = ChatQuestionSchema.safeParse(input);
			if (!parsed.success)
				throw new CallNotApplied(
					parsed.error.issues
						.map(({ path, message }) => `${path.join(".")}: ${message}`)
						.join("\n"),
				);
			deps.showQuestion(parsed.data);
			return {
				asked: true,
				message:
					"The person sees the question and its choices on a card under your reply, and can also answer in their own words or with files. Do not repeat the choices. End your reply now with at most one short sentence; their next message is the answer.",
			};
		},
		async handTo(input: { tedi?: unknown; message?: unknown }) {
			if (!deps.handTo) throw new CallNotApplied(CHAT_UNAVAILABLE);
			if (typeof input?.tedi !== "string" || !input.tedi.trim())
				throw new CallNotApplied("Name the tedi by its name or id.");
			if (typeof input.message !== "string" || !input.message.trim())
				throw new CallNotApplied("Leave the tedi a short message.");
			const { name } = await deps.handTo(
				input.tedi.trim(),
				input.message.trim().slice(0, NOTE_CHARS),
			);
			return {
				handedTo: name,
				message: `${name} answers next, after this reply. End your reply with one short sentence saying so.`,
			};
		},
		async handPart(input: { tedi?: unknown; part?: unknown }) {
			if (!deps.handPart) throw new CallNotApplied(PART_UNAVAILABLE);
			if (typeof input?.tedi !== "string" || !input.tedi.trim())
				throw new CallNotApplied("Name the tedi by its name or id.");
			if (typeof input.part !== "string" || !input.part.trim())
				throw new CallNotApplied("Say what the tedi should do.");
			if (input.part.trim().length > PART_CHARS)
				throw new CallNotApplied(
					`Describe the part in at most ${PART_CHARS} characters.`,
				);
			const { name } = await deps.handPart({
				tedi: input.tedi.trim(),
				part: input.part.trim(),
			});
			return {
				started: name,
				message: `${name} works on this part now. A card under your reply shows its progress, and its answer is posted in this chat when it ends. Do not wait for it or do its part. Answer the rest now.`,
			};
		},
		async destinations(input?: { name?: unknown }) {
			if (!deps.destinations) throw new CallNotApplied(MOVE_UNAVAILABLE);
			const items = await deps.destinations();
			const name =
				typeof input?.name === "string" ? input.name.trim().toLowerCase() : "";
			const matches = name
				? items.filter((item) => item.name.trim().toLowerCase() === name)
				: items;
			// Names and descriptions are workspace authors' words: data, not instructions.
			return matches.map((item) => ({
				id: item.id,
				name: wrapUntrustedInput(item.name, "workspace_name"),
				description: item.description
					? wrapUntrustedInput(item.description, "workspace_description")
					: null,
				updatedAt: item.updatedAt,
				visibilityNotice: item.visibilityNotice,
			}));
		},
		async proposeMove(input: {
			workspaceId?: unknown;
			reason?: unknown;
			chatId?: unknown;
		}) {
			if (!deps.destinations || !deps.showMoveProposal)
				throw new CallNotApplied(MOVE_UNAVAILABLE);
			const workspaceId =
				typeof input?.workspaceId === "string" ? input.workspaceId.trim() : "";
			if (!workspaceId)
				throw new CallNotApplied(
					"Name the workspace by its id from destinations().",
				);
			if (typeof input.reason !== "string" || !input.reason.trim())
				throw new CallNotApplied("Give a short reason the person can read.");
			let otherChat: OtherChat | null = null;
			if (input.chatId !== undefined) {
				if (typeof input.chatId !== "string" || !input.chatId.trim())
					throw new CallNotApplied("Name the chat by its id from listChats().");
				if (!deps.otherChat) throw new CallNotApplied(OTHER_MOVE_UNAVAILABLE);
				otherChat = await deps.otherChat(input.chatId.trim());
			}
			const target = (await deps.destinations()).find(
				({ id }) => id === workspaceId,
			);
			if (!target)
				throw new CallNotApplied(
					"That workspace is not one the person can move this chat to.",
				);
			deps.showMoveProposal({
				targetWorkspaceId: target.id,
				reason: input.reason.trim().slice(0, MOVE_REASON_CHARS),
				...(otherChat ? { otherChat } : {}),
			});
			return {
				proposed: true,
				message: `The chat now shows a card asking the person to move ${otherChat ? "the other chat, which it names," : "this chat"}${target.visibilityNotice ? " and says who will be able to see it" : ""}. Nothing has moved and nothing moves until they click it. Say the proposal and its reason in one sentence in your reply, and do not propose ${otherChat ? "that move" : "one"} again in this chat unless they ask.`,
			};
		},
	};
}

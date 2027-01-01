/**
 * What the API asks a workspace to do in a chat for a person who is not there:
 * open the chat, then run turns in it when something happens.
 */
export type OpenPersonChat = {
	/** Chosen by the caller, so a repeat opens no second chat. */
	chatId: string;
	/** The person the chat is for. Later turns run with their access. */
	personId: string;
	/** Who answers in the chat; null is the workspace agent. */
	tediId: string | null;
	title: string;
} & (
	| {
			/** What the person asked for, as the chat shows it. */
			text: string;
			/** The first reply. */
			reply: string;
	  }
	/** Something Tedix tells the person; nobody asked and nobody replies. */
	| {
			/** Shown as plain words, never as Markdown. */
			notice: string;
			/** Pages in Tedix the person can open from it. */
			links?: { label: string; href: string }[];
	  }
);

export type PersonChatTurn = {
	chatId: string;
	/** Chosen by the caller, so a repeat runs nothing twice. */
	turnId: string;
	tediId: string | null;
	/** What the model reads. */
	text: string;
	/** What the chat shows instead of `text`. */
	displayText: string;
};

export type PersonChatTurnResult =
	| { status: "started" }
	/** Another turn is working, or the chat is being moved; send it again. */
	| { status: "busy" }
	/** The chat was deleted, or its person can no longer chat here. */
	| { status: "gone" }
	/** The person moved the chat; send the turn there. */
	| { status: "moved"; workspaceId: string; chatId: string };

/**
 * What a person asked outside their chats, with `tedix ask`, the MCP ask tool
 * or the command line, and the replies of the run that answers it.
 */
export type AskedChatMessage = {
	/** Chosen by the caller, so the same conversation finds the same chat. */
	chatId: string;
	personId: string;
	/** The run that answers. It names the turn, so a repeat writes nothing twice. */
	runId: string;
} & (
	| {
			text: string;
			/** A coding agent signed in by the person wrote it, not the person. */
			byAgent?: true;
	  }
	| { reply: { messageId: string; text: string } }
);

export type AskedChatMessageResult =
	| { status: "saved" }
	/** The person deleted the chat or the message, or cannot chat there. */
	| { status: "gone" }
	/** The chat is being moved; send it again. */
	| { status: "busy" }
	/** The person moved the chat; send it there. */
	| { status: "moved"; workspaceId: string; chatId: string };

/** A new message in a chat, sent by the app for the person it belongs to. */
export type PersonTaskTurn = {
	chatId: string;
	/** Chosen by the caller, so a repeat runs nothing twice. */
	turnId: string;
	personId: string;
	text: string;
};

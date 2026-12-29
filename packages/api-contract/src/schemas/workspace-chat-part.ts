/** One part of a person's message, handed to a named tedi as its own run. */
export type ChatPart = {
	/** Where the tedi works on it: a side chat of the chat that handed it out. */
	workspaceId: string;
	conversationId: string;
	turnId: string;
	tediId: string;
	name: string;
	/** What the tedi was asked to do. */
	request: string;
};

/** `waiting`: the tedi needs the person to decide on a card in its chat. */
export type ChatPartStatus =
	| "working"
	| "waiting"
	| "done"
	| "failed"
	| "stopped";

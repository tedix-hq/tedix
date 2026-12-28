/**
 * The controls of a workspace chat itself, typed at the start of a message.
 * The composer runs `/side` and `/fork`; the workspace object runs the rest.
 * Skills and app commands are data and are not listed here.
 */
export const WORKSPACE_CHAT_COMMANDS = [
	{ name: "side", description: "Ask a question in a side chat." },
	{ name: "fork", description: "Continue this conversation in a new chat." },
	{ name: "compact", description: "Summarize older messages now." },
	{ name: "clear", description: "Start the agent fresh in this chat." },
	{ name: "goal", description: "Keep working until a criterion is met." },
] as const;

export type WorkspaceChatCommandName =
	(typeof WORKSPACE_CHAT_COMMANDS)[number]["name"];

/** The most turns a goal runs before it stops on its own. */
export const WORKSPACE_GOAL_TURN_LIMIT = 10;

/** The longest criterion a goal keeps. */
export const WORKSPACE_GOAL_MAX_CHARS = 2_000;

export interface WorkspaceChatCommand {
	name: WorkspaceChatCommandName;
	/** What follows the command, trimmed. */
	argument: string;
}

/**
 * The command a message is, or null for an ordinary message. A command starts
 * the message. Only `/side` and `/goal` take more text; anything after the
 * others makes it an ordinary message, so nothing written is dropped.
 */
export function parseWorkspaceChatCommand(
	text: string,
): WorkspaceChatCommand | null {
	const match = /^\/(side|fork|compact|clear|goal)(?:\s+([\s\S]*))?$/.exec(
		text.trim(),
	);
	if (!match) return null;
	const name = match[1] as WorkspaceChatCommandName;
	const argument = (match[2] ?? "").trim();
	if (argument && name !== "side" && name !== "goal") return null;
	return { name, argument };
}

/** The goal a chat is working toward. */
export interface WorkspaceChatGoal {
	criterion: string;
	/** Turns that have finished under it. */
	turns: number;
	limit: number;
}

/** Why a goal is no longer active. */
export type WorkspaceChatGoalEnd =
	| "met"
	| "cleared"
	| "stopped"
	| "turn_limit"
	| "failed";

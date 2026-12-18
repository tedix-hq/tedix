import { isRecord } from "@tedix/api-contract/utils/is-record";
import { normalizeCodeResult } from "./code-result";
import type {
	CommandContext,
	CommandHandler,
	CommandSpec,
} from "./command-types";
import { printReadPayload, printUnknownPayload } from "./format-payloads";
import { firstWord } from "./shared";

async function handleMessages(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	printReadPayload(
		await ctx.client.readHomeMessages({
			conversationId: args.trim() || ctx.conversationId,
			limit: ctx.limit ?? 20,
			...(ctx.cursor ? { cursor: ctx.cursor } : {}),
		}),
		ctx.json,
		ctx.output,
	);
	return 0;
}

async function handleConversations(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	const search = args.trim() || ctx.search;
	const result = await ctx.client.listHomeConversations({
		includeArchived: ctx.includeArchived,
		limit: ctx.limit ?? 20,
		...(ctx.channel ? { channel: ctx.channel } : {}),
		...(ctx.cursor ? { cursor: ctx.cursor } : {}),
		...(search ? { search } : {}),
	});
	printReadPayload(
		ctx.json ? result : normalizeCodeResult(result).value,
		ctx.json,
		ctx.output,
	);
	return 0;
}

async function handleRename(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	// argv keeps a quoted id with spaces as one word; joined text cannot.
	const [conversationId, title] =
		ctx.positionals && ctx.positionals.length >= 2
			? [ctx.positionals[0]!.trim(), ctx.positionals.slice(1).join(" ")]
			: firstWord(args);
	if (!conversationId || !title.trim()) {
		throw new Error("rename requires a conversationId and a title");
	}
	printUnknownPayload(
		await ctx.client.renameConversation({
			conversationId,
			title: title.trim(),
		}),
		ctx.json,
		ctx.output,
	);
	return 0;
}

function pinHandler(pinned: boolean): CommandHandler {
	return async (args, ctx) => {
		const conversationId = args.trim();
		if (!conversationId) {
			throw new Error(`${pinned ? "pin" : "unpin"} requires a conversationId`);
		}
		printUnknownPayload(
			await ctx.client.pinConversation({ conversationId, pinned }),
			ctx.json,
			ctx.output,
		);
		return 0;
	};
}

async function handleDelete(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	const conversationId = args.trim();
	if (!conversationId) throw new Error("delete requires a conversationId");
	const result = await ctx.client.deleteConversation({ conversationId });
	const value = normalizeCodeResult(result).value;
	if (
		!ctx.json &&
		isRecord(value) &&
		value.ok === true &&
		value.hardDeleted === true
	) {
		(ctx.output ?? console).log(
			`Deleted ${value.conversationId}; canceled runs=${value.canceledRunCount}.`,
		);
	} else {
		printUnknownPayload(result, ctx.json, ctx.output);
	}
	return 0;
}

export const CONVERSATION_COMMANDS: CommandSpec[] = [
	{
		argHint: "[conversationId]",
		handler: handleMessages,
		name: "messages",
		summary: "Read transcript messages",
	},
	{
		argHint: "[search]",
		handler: handleConversations,
		name: "conversations",
		summary: "List or search Home conversations",
	},
	{
		argHint: "<conversationId> <title>",
		handler: handleRename,
		name: "rename",
		summary: "Rename a Home conversation (shows in Tedix OS + CLI)",
	},
	{
		argHint: "<conversationId>",
		handler: pinHandler(true),
		name: "pin",
		summary: "Pin a Home conversation to the top (org-shared)",
	},
	{
		argHint: "<conversationId>",
		handler: pinHandler(false),
		name: "unpin",
		summary: "Unpin a Home conversation",
	},
	{
		argHint: "<conversationId>",
		handler: handleDelete,
		name: "delete",
		summary:
			"Permanently delete a Home conversation and cancel its active runs",
	},
];

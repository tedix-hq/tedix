import * as z from "zod";

/** Most groups one person can have, and most chats across them. */
const CHAT_GROUPS_LIMIT = 100;
const GROUPED_CHATS_LIMIT = 2_000;
export const CHAT_GROUP_NAME_LIMIT = 60;

export const ChatGroupNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(CHAT_GROUP_NAME_LIMIT);
const GroupIdSchema = z.string().min(1).max(64);
/** A chat's full id: `ws:<workspace>:<chat>`, or an older chat's own id. */
const GroupedChatIdSchema = z.string().min(1).max(200);

/**
 * One of a person's own groups in their chat list, in the order they chose.
 * It names chats and gives nobody access: a chat the person can no longer
 * open stays out of their list as before.
 */
export const ChatGroupSchema = z.object({
	id: GroupIdSchema,
	name: z.string(),
	folded: z.boolean(),
	chatIds: z.array(z.string()),
});
export type ChatGroup = z.infer<typeof ChatGroupSchema>;

export const ChatGroupsSchema = z.object({
	groups: z.array(ChatGroupSchema),
	/** Why the change was not made, in words for the person. */
	refused: z.string().optional(),
});
export type ChatGroups = z.infer<typeof ChatGroupsSchema>;

export const ChatGroupsChangeSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("create"),
		name: ChatGroupNameSchema,
		/** Put these chats in it. A group with this name takes them instead. */
		chatIds: z.array(GroupedChatIdSchema).max(200).optional(),
	}),
	z.strictObject({
		action: z.literal("rename"),
		groupId: GroupIdSchema,
		name: ChatGroupNameSchema,
	}),
	/** The chats stay; they go back to their usual place in the list. */
	z.strictObject({ action: z.literal("remove"), groupId: GroupIdSchema }),
	/** Before another group, or last with null. */
	z.strictObject({
		action: z.literal("move"),
		groupId: GroupIdSchema,
		beforeGroupId: GroupIdSchema.nullable(),
	}),
	z.strictObject({
		action: z.literal("fold"),
		groupId: GroupIdSchema,
		folded: z.boolean(),
	}),
	/** A chat is in one group at most; null takes it out. */
	z.strictObject({
		action: z.literal("place"),
		chatIds: z.array(GroupedChatIdSchema).min(1).max(200),
		groupId: GroupIdSchema.nullable(),
	}),
]);
export type ChatGroupsChange = z.infer<typeof ChatGroupsChangeSchema>;

/** Used by the store that keeps the groups and by the screen while it waits. */
export function applyChatGroupsChange(
	groups: ChatGroup[],
	change: ChatGroupsChange,
	newId: () => string = () => crypto.randomUUID(),
): ChatGroups {
	const refuse = (refused: string): ChatGroups => ({ groups, refused });
	const named = (name: string) =>
		groups.find((group) => group.name.toLowerCase() === name.toLowerCase());
	const put = (
		list: ChatGroup[],
		chatIds: readonly string[],
		groupId: string | null,
	): ChatGroups => {
		const moving = new Set(chatIds);
		const next = list.map((group) => {
			const kept = group.chatIds.filter((id) => !moving.has(id));
			return {
				...group,
				chatIds: group.id === groupId ? [...kept, ...moving] : kept,
			};
		});
		return next.reduce((sum, group) => sum + group.chatIds.length, 0) >
			GROUPED_CHATS_LIMIT
			? refuse(`Folders can hold ${GROUPED_CHATS_LIMIT} chats together.`)
			: { groups: next };
	};

	if (change.action === "create") {
		const existing = named(change.name);
		if (existing) return put(groups, change.chatIds ?? [], existing.id);
		if (groups.length >= CHAT_GROUPS_LIMIT)
			return refuse(`You can have ${CHAT_GROUPS_LIMIT} folders.`);
		const id = newId();
		return put(
			[...groups, { id, name: change.name, folded: false, chatIds: [] }],
			change.chatIds ?? [],
			id,
		);
	}
	if (change.action === "place" && change.groupId === null)
		return put(groups, change.chatIds, null);
	const group = groups.find((entry) => entry.id === change.groupId);
	if (!group) return refuse("This folder no longer exists.");
	const replaced = (next: ChatGroup): ChatGroups => ({
		groups: groups.map((entry) => (entry.id === group.id ? next : entry)),
	});
	switch (change.action) {
		case "place":
			return put(groups, change.chatIds, group.id);
		case "rename": {
			const other = named(change.name);
			return other && other.id !== group.id
				? refuse(`You already have a folder named “${other.name}”.`)
				: replaced({ ...group, name: change.name });
		}
		case "fold":
			return replaced({ ...group, folded: change.folded });
		case "remove":
			return { groups: groups.filter((entry) => entry.id !== group.id) };
		case "move": {
			if (change.beforeGroupId === group.id) return { groups };
			const rest = groups.filter((entry) => entry.id !== group.id);
			const at = rest.findIndex((entry) => entry.id === change.beforeGroupId);
			return {
				groups:
					at < 0
						? [...rest, group]
						: [...rest.slice(0, at), group, ...rest.slice(at)],
			};
		}
	}
}

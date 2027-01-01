import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import { expect, it } from "vite-plus/test";
import { mergeChatPages } from "./asked-chat-management";

const chat = (id: string, minute: number) =>
	({
		id,
		lastMessageAt: `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`,
	}) as HomeConversation;

it("pages through two chat lists without skipping or repeating a chat", () => {
	const home = [chat("home:a", 50), chat("home:b", 30), chat("home:c", 10)];
	const own = [
		chat("ws:w:1", 55),
		chat("ws:w:2", 50),
		chat("ws:w:3", 49),
		chat("ws:w:4", 5),
	];
	const position = (entry: HomeConversation) => ({
		at: entry.lastMessageAt ?? "",
		id: entry.id,
	});
	const older = (list: HomeConversation[], cursor: string | null) => {
		const [at = "", id = ""] = cursor?.split("|") ?? [];
		return cursor
			? list.filter(
					(entry) =>
						position(entry).at < at ||
						(position(entry).at === at && entry.id < id),
				)
			: list;
	};
	const limit = 2;
	const seen: string[] = [];
	let cursor: string | null = null;
	for (let page = 0; page < 10; page += 1) {
		const nextHome = older(home, cursor);
		const nextOwn = older(own, cursor);
		const homePage = nextHome.slice(0, limit);
		const ownPage = nextOwn.slice(0, limit);
		const last = homePage.at(-1);
		const merged = mergeChatPages(
			{
				conversations: homePage,
				nextCursor:
					last && nextHome.length > limit
						? `${last.lastMessageAt}|${last.id}`
						: null,
			},
			{
				conversations: ownPage,
				end: nextOwn.length > limit ? position(ownPage.at(-1)!) : null,
			},
			limit,
		);
		seen.push(...merged.conversations.map(({ id }) => id));
		cursor = merged.nextCursor;
		if (!cursor) break;
	}
	expect(seen).toEqual([
		"ws:w:1",
		"ws:w:2",
		"home:a",
		"ws:w:3",
		"home:b",
		"home:c",
		"ws:w:4",
	]);
});

import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Drafts = typeof import("./workspace-chat-draft") &
	typeof import("./chat-draft-storage");

/** A window: its own session storage and page, sharing local storage. */
class Window {
	private session: Record<string, string> = {};
	private page: Drafts | undefined;

	async open(account: string) {
		vi.resetModules();
		this.page = {
			...(await import("./workspace-chat-draft")),
			...(await import("./chat-draft-storage")),
		};
		this.in(({ openChatDrafts }) => openChatDrafts(account));
		return this;
	}

	in<T>(run: (page: Drafts) => T): T {
		sessionStorage.clear();
		for (const [key, value] of Object.entries(this.session))
			sessionStorage.setItem(key, value);
		const result = run(this.page!);
		this.session = { ...sessionStorage };
		return result;
	}

	write = (chat: string | null, text: string) =>
		this.in((page) => page.writeWorkspaceChatDraft("ws", chat, text));
	read = (chat: string | null) =>
		this.in((page) => page.readWorkspaceChatDraft("ws", chat));
}

const userAgent = (value: string) =>
	vi.spyOn(navigator, "userAgent", "get").mockReturnValue(value);

beforeEach(() => {
	localStorage.clear();
	userAgent("Mozilla/5.0 TedixDesktop/0.1.138");
});
afterEach(() => vi.restoreAllMocks());

it("keeps each window's unsent text and brings it back after the app restarts", async () => {
	const one = await new Window().open("ana");
	const two = await new Window().open("ana");
	one.write("c1", "First window");
	two.write("c2", "Second window");
	one.write(null, "One new chat");
	expect(two.read(null)).toBe("One new chat");
	two.write(null, "Another new chat");
	expect(one.read(null)).toBe("One new chat");
	// Sending in one window leaves the text the other one saved.
	one.write(null, "");
	expect(one.read(null)).toBe("");
	expect(two.read(null)).toBe("Another new chat");

	const restarted = await new Window().open("ana");
	expect(restarted.read("c1")).toBe("First window");
	expect(restarted.read("c2")).toBe("Second window");
	expect(restarted.read(null)).toBe("Another new chat");
});

it("shows no unsent text to the next account, in the same window or after a restart", async () => {
	const window = await new Window().open("ana");
	window.write("c1", "Private");
	// The session ended without signing out, so nothing was removed yet.
	await window.open("ben");
	expect(window.read("c1")).toBe("");
	expect(JSON.stringify({ ...localStorage })).not.toContain("Private");

	window.write("c1", "Ben's text");
	window.in((page) => page.clearChatDrafts());
	expect((await new Window().open("ben")).read("c1")).toBe("");
});

it("saves no copy outside the window in a browser", async () => {
	userAgent("Mozilla/5.0");
	(await new Window().open("ana")).write("c1", "Tab text");
	expect(localStorage.length).toBe(0);
	expect((await new Window().open("ana")).read("c1")).toBe("");
});

it("returns text typed in a chat's own window to the window it left", async () => {
	const left = new Map<string, string>();
	userAgent("Mozilla/5.0");
	vi.stubGlobal("name", "tedix-pop-out:c1");
	vi.stubGlobal("opener", {
		closed: false,
		sessionStorage: {
			setItem: (key: string, value: string) => left.set(key, value),
		},
	});
	const own = await new Window().open("ana");
	own.write("c1", "Typed in its own window");
	expect([...left.values()]).toEqual(["Typed in its own window"]);
	expect(Object.values({ ...localStorage })).toEqual([
		"Typed in its own window",
	]);
	own.write("c1", "");
	expect([...left.values()]).toEqual([""]);
	vi.unstubAllGlobals();
});

it("shows a draft the Chat page kept under its own name", async () => {
	const saved = "tedix.workspace-chat.saved.ana.";
	const chat = JSON.stringify(["ana", "ws"]);
	localStorage.setItem(
		`${saved}tedix.workspace-chat.draft.chat:${chat}.c1`,
		"Typed before the update",
	);
	localStorage.setItem(
		`${saved}tedix.workspace-chat.draft.chat:${chat}.new`,
		"A new chat",
	);
	localStorage.setItem(
		`${saved}tedix.workspace-chat.attachments.${JSON.stringify([`chat:${chat}`, "c1"])}`,
		"[]",
	);
	const window = await new Window().open("ana");
	expect(window.read("c1")).toBe("Typed before the update");
	expect(window.read(null)).toBe("");
	expect(Object.keys(localStorage).sort()).toEqual([
		`${saved}tedix.workspace-chat.attachments.${JSON.stringify(["ws", "c1"])}`,
		`${saved}tedix.workspace-chat.draft.chat:${chat}.new`,
		`${saved}tedix.workspace-chat.draft.ws.c1`,
	]);
});

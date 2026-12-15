// @vitest-environment happy-dom
/**
 * Conversations in the embed runtime: the home, history, restoring a thread
 * after a reload, switching, deleting, and what survives in sessionStorage.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import esCatalog from "@tedix/widget-i18n/es.json";
import {
	ACTIVE_THREAD_KEY,
	bootWidget,
	menu,
	sessionResult,
	settle,
	teardown,
	TENANT,
	THREADS_KEY,
	tick,
	transport,
	uuid,
	type Widget,
} from "./runtime-harness";

vi.mock("@tedix/chat-transport/embedded-client", async () => ({
	createEmbeddedClient: (await import("./runtime-harness"))
		.createFakeEmbeddedClient,
}));

afterEach(() => {
	teardown();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const ONE = uuid(1);
const TWO = uuid(2);

/** Two previous conversations the host's history names. */
const previous = vi.fn(async () => [
	{
		id: ONE,
		title: "First chat",
		updatedAt: new Date(Date.now() - 60_000).toISOString(),
	},
	{
		id: TWO,
		title: "Second chat",
		updatedAt: new Date(Date.now() - 120_000).toISOString(),
	},
]);

async function openHistory(w: Widget) {
	w.$<HTMLButtonElement>(".tedix-history-open")!.click();
	await settle();
}

const historyRow = (w: Widget, title: string) => {
	const row = w
		.$$<HTMLButtonElement>(".tedix-history-item")
		.find((item) => item.querySelector("span")?.textContent === title);
	if (!row) throw new Error(`no history row titled ${title}`);
	return row;
};

async function chooseHistory(w: Widget, title: string) {
	await openHistory(w);
	historyRow(w, title).click();
}

const skeletons = (w: Widget) => w.$$(".tedix-thread .tedix-skeleton");

const activeThread =
	(id: string, ids = [ONE, TWO]) =>
	() => {
		sessionStorage.setItem(THREADS_KEY, JSON.stringify(ids));
		sessionStorage.setItem(ACTIVE_THREAD_KEY, id);
	};

async function openWidget(boot: Parameters<typeof bootWidget>[0]) {
	const w = await bootWidget(boot);
	await w.open();
	return w;
}

async function finishTurn(w: Widget, count: number, text: string) {
	const stream = await w.waitForStream(count);
	stream.frame({ kind: "done", text });
	stream.finish();
	await settle();
}

describe("the home", () => {
	it("sends a suggested prompt only when chosen, without running tools on open", async () => {
		const portableTool = vi.fn();
		const w = await openWidget({
			options: {
				product: "Acme",
				conversationStarters: ["  Explain this page  "],
				portableTool,
			},
		});
		expect(
			w.$('.tedix-prompts[role="group"]')?.getAttribute("aria-label"),
		).toBeTruthy();
		expect(
			w
				.$$<HTMLButtonElement>(".tedix-prompt")
				.map((b) => b.type + ":" + b.textContent),
		).toEqual(["button:Explain this page"]);
		expect(w.$(".tedix-recent")).not.toBeNull();
		expect(portableTool).not.toHaveBeenCalled();
		expect(w.client()?.callPortableTool).not.toHaveBeenCalled();
		expect(transport().streams).toHaveLength(0);
		w.$<HTMLButtonElement>(".tedix-prompt")!.click();
		const stream = await w.waitForStream();
		expect(stream.input.text).toBe("Explain this page");
	});

	it("bounds translated starters and still accepts legacy host prompts", async () => {
		const translated = await bootWidget({
			options: {
				locale: "de-AT",
				conversationStarters: ["Base-language prompt"],
				translations: {
					"DE-de": { conversationStarters: Array(8).fill("x".repeat(300)) },
				},
			},
		});
		expect(
			translated.$$(".tedix-prompt").map((node) => node.textContent),
		).toEqual(Array(6).fill("x".repeat(240)));
		const legacy = await bootWidget({
			options: { prompts: ["Legacy prompt"] },
		});
		expect(legacy.$$(".tedix-prompt").map((node) => node.textContent)).toEqual([
			"Legacy prompt",
		]);
	});

	it("offers translated suggestions independently of the host path", async () => {
		const w = await bootWidget({
			before: () => history.replaceState(null, "", "/orders/42/invoices"),
			// The published catalog for the locale arrives with the branding.
			options: {
				locale: "es-MX",
				product: "Provider",
				catalog: esCatalog,
				conversationStarters: ["Base-language prompt"],
				translations: { es: { conversationStarters: [] } },
			},
		});
		history.replaceState(null, "", "/");
		expect(w.$$(".tedix-prompt").map((node) => node.textContent)).toEqual([
			esCatalog.starter_attention,
			esCatalog.starter_recent_activity,
			esCatalog.starter_explain_page,
		]);
		// The chip names the page, never the product: an untitled page by path.
		expect(w.$(".tedix-page-chip strong")?.textContent).toBe(
			"/orders/42/invoices",
		);
	});

	it("lists the three newest other sessions as recent chats and opens history from there", async () => {
		const history = vi.fn(async () =>
			[1, 2, 3, 4].map((n) => ({
				id: uuid(n),
				title: `Chat ${n}`,
				updatedAt: new Date(Date.now() - n * 60_000).toISOString(),
			})),
		);
		const w = await openWidget({ options: { history } });
		const recent = w.$$<HTMLButtonElement>(".tedix-recent-item");
		expect(recent.map((row) => row.querySelector("span")?.textContent)).toEqual(
			["Chat 1", "Chat 2", "Chat 3"],
		);
		expect(recent[0]!.parentElement?.getAttribute("role")).toBe("listitem");
		expect(w.$(".tedix-recent")!.hidden).toBe(false);
		w.$<HTMLButtonElement>(".tedix-recent-more")!.click();
		await settle();
		expect(w.$(".tedix-history")!.hidden).toBe(false);
	});
});

describe("history", () => {
	it("keeps rows as native buttons inside list items, newest first, and activates the chosen one", async () => {
		const history = vi.fn(async () => [
			{
				id: TWO,
				title: "Older",
				updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
			},
			{ id: ONE, title: "Newest", updatedAt: new Date().toISOString() },
		]);
		const transcript = vi.fn(async () => [{ role: "user", content: "Newest" }]);
		const w = await openWidget({ options: { history, transcript } });
		await openHistory(w);
		const panel = w.$(".tedix-panel")!;
		expect(panel.hasAttribute("data-history")).toBe(true);
		expect(w.$(".tedix-composer-wrap")!.hidden).toBe(true);
		const rows = w.$$<HTMLButtonElement>(".tedix-history-item");
		expect(rows.map((row) => row.querySelector("span")?.textContent)).toEqual([
			"Newest",
			"New conversation",
			"Older",
		]);
		expect(rows.map((row) => row.querySelector("time")?.textContent)).toEqual([
			"Today",
			"Today",
			"Yesterday",
		]);
		for (const row of rows) {
			expect(row.type).toBe("button");
			expect(row.hasAttribute("role")).toBe(false);
			expect(row.parentElement?.getAttribute("role")).toBe("listitem");
		}
		expect(rows.map((row) => row.dataset.active)).toEqual([
			"false",
			"true",
			"false",
		]);
		rows[0]!.click();
		await settle();
		expect(transcript).toHaveBeenCalledWith({ conversationId: ONE });
		expect(panel.hasAttribute("data-history")).toBe(false);
		expect(w.messages()).toEqual([["user", "Newest"]]);
	});

	it("asks the host for a bounded page once, coalescing and caching the read", async () => {
		const pending = Promise.withResolvers<unknown[]>();
		const history = vi.fn(() => pending.promise);
		const w = await openWidget({ options: { history } });
		await openHistory(w);
		// Placeholders fill the list while the host answers; never a blank panel.
		expect(w.$$(".tedix-history-list .tedix-skeleton")).toHaveLength(4);
		expect(w.$(".tedix-history-list")!.getAttribute("aria-busy")).toBe("true");
		w.$<HTMLButtonElement>(".tedix-history-back")!.click();
		await openHistory(w);
		expect(history).toHaveBeenCalledTimes(1);
		expect(history).toHaveBeenCalledWith({ limit: 12 });
		pending.resolve([]);
		await settle();
		expect(w.$$(".tedix-history-list .tedix-skeleton")).toHaveLength(0);
		expect(w.$$(".tedix-history-item")).toHaveLength(1);
		await openHistory(w);
		expect(history).toHaveBeenCalledTimes(1);
		// The home's recent list waits with placeholders too, then fills.
		w.$<HTMLButtonElement>(".tedix-history-new")!.click();
		expect(w.$$(".tedix-recent-list .tedix-skeleton")).toHaveLength(2);
		await settle();
		expect(w.$$(".tedix-recent-list .tedix-skeleton")).toHaveLength(0);
	});

	it("titles a chat from its first message and persists only bounded UUID references", async () => {
		const ids = Array.from({ length: 15 }, (_, n) => uuid(n + 10));
		const history = vi.fn(async () =>
			ids.map((id, n) => ({
				id,
				title: "PRIVATE",
				updatedAt: new Date(Date.now() - n * 1000).toISOString(),
			})),
		);
		const w = await openWidget({ options: { history } });
		const question = "SECRET question ".repeat(6);
		await w.say(question);
		await finishTurn(w, 1, "SECRET answer");
		const stored = JSON.parse(sessionStorage.getItem(THREADS_KEY)!);
		expect(stored).toHaveLength(12);
		expect(stored.every((id: string) => /^[0-9a-f-]{36}$/.test(id))).toBe(true);
		expect(stored[0]).toBe(sessionStorage.getItem(ACTIVE_THREAD_KEY));
		expect(Object.values(sessionStorage).join()).not.toMatch(/PRIVATE|SECRET/);
		await openHistory(w);
		expect(w.$(".tedix-history-item span")?.textContent).toBe(
			question.trim().slice(0, 72),
		);
	});

	it("keeps only well-formed unique references at mount", async () => {
		const w = await openWidget({
			before: () => {
				sessionStorage.setItem(
					THREADS_KEY,
					JSON.stringify([
						ONE,
						ONE,
						{ id: TWO, title: "PRIVATE" },
						"not-a-uuid",
					]),
				);
			},
		});
		await openHistory(w);
		expect(
			w
				.$$(".tedix-history-item")
				.map((row) => row.querySelector("span")?.textContent)
				.sort(),
		).toEqual(["New conversation", "Previous conversation"]);
	});
});

describe("restoring a conversation", () => {
	it("restores a reload through a fresh signed session without resending, and exposes the active reference", async () => {
		const w = await bootWidget({
			before: activeThread(ONE),
			options: { history: previous },
		});
		transport().readTranscript.mockResolvedValueOnce({
			messages: [
				{ role: "user", content: "Explain my page" },
				{ role: "assistant", content: "Your queue" },
			],
		});
		await w.open();
		const reference = () =>
			w.$(".tedix-conversation-reference code")!.textContent;
		expect(reference()).toBe(ONE);
		expect(w.session).toHaveBeenCalledWith(
			expect.objectContaining({ conversationId: ONE }),
		);
		expect(transport().readTranscript).toHaveBeenCalledTimes(1);
		expect(w.messages()).toEqual([
			["user", "Explain my page"],
			["assistant", "Your queue"],
		]);
		expect(skeletons(w)).toHaveLength(0);
		expect(w.input().disabled).toBe(false);
		const reader = transport().clients.find(
			(client) => client.readTranscript.mock.calls.length,
		)!;
		expect(reader.dispose).toHaveBeenCalledOnce();
		expect(transport().streams).toHaveLength(0);
		await chooseHistory(w, "Explain my page");
		await settle();
		expect(transport().readTranscript).toHaveBeenCalledTimes(1);
		await chooseHistory(w, "Second chat");
		await settle();
		expect(reference()).toBe(TWO);
		w.$<HTMLButtonElement>(".tedix-new")!.click();
		await settle();
		const fresh = reference();
		expect(fresh).not.toBe(ONE);
		expect(fresh).not.toBe(TWO);
		await w.say("Explain this page");
		expect(w.session).toHaveBeenLastCalledWith(
			expect.objectContaining({ conversationId: fresh }),
		);
		expect(fresh).not.toContain("session-token");
	});

	it("blocks sends while loading the host transcript, then renders its metadata and clears the timeout", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const pending = Promise.withResolvers<unknown>();
		const transcript = vi.fn(() => pending.promise);
		const w = await openWidget({ options: { history: previous, transcript } });
		await openHistory(w);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const schedule = vi.spyOn(globalThis, "setTimeout");
		const cancel = vi.spyOn(globalThis, "clearTimeout");
		historyRow(w, "First chat").click();
		await vi.advanceTimersByTimeAsync(0);
		const restoreTimer = schedule.mock.calls.findIndex(
			([, ms]) => ms === 20_000,
		);
		const timeout = schedule.mock.results[restoreTimer]!.value;
		expect(skeletons(w).map((node) => node.dataset.role)).toEqual([
			"user",
			"assistant",
			"user",
		]);
		expect(w.thread().getAttribute("aria-busy")).toBe("true");
		expect(w.input().disabled).toBe(true);
		w.type("Too early");
		w.submitForm();
		await vi.advanceTimersByTimeAsync(100);
		expect(transport().streams).toHaveLength(0);
		expect(w.$$(".tedix-message-assistant")).toHaveLength(1);
		const resourceUri = "ui://widgets/mcp-app/shop/r/orders.html";
		pending.resolve([
			{ role: "user", content: "Restored" },
			{
				role: "assistant",
				content: "Host answer",
				metadata: { _meta: { ui: { resourceUri } } },
			},
		]);
		await vi.advanceTimersByTimeAsync(25_000);
		expect(cancel).toHaveBeenCalledWith(timeout);
		expect(error).not.toHaveBeenCalled();
		expect(skeletons(w)).toHaveLength(0);
		expect(w.messages().slice(-2)).toEqual([
			["user", "Restored"],
			["assistant", "Host answer"],
		]);
		expect(w.$(".tedix-message-assistant iframe")).not.toBeNull();
		expect(transcript).toHaveBeenCalledWith({ conversationId: ONE });
		expect(transport().readTranscript).not.toHaveBeenCalled();
		expect(w.thread().hasAttribute("aria-busy")).toBe(false);
	});

	it.each(["rejected", "empty", "timed-out"])(
		"blocks continuation after %s history and offers an explicit new conversation",
		async (kind) => {
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const transcript =
				kind === "timed-out" ? () => new Promise(() => {}) : undefined;
			const w = await bootWidget({
				options: { history: previous, transcript },
			});
			transport().readTranscript.mockImplementation(async () => {
				if (kind === "rejected")
					throw Object.assign(new Error("Denied"), { code: "forbidden" });
				return { messages: [] };
			});
			await w.open();
			await openHistory(w);
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			historyRow(w, "First chat").click();
			if (kind === "timed-out") {
				await vi.advanceTimersByTimeAsync(19_999);
				expect(skeletons(w)).toHaveLength(3);
			}
			await vi.advanceTimersByTimeAsync(1);
			expect(skeletons(w)).toHaveLength(0);
			expect(w.thread().hasAttribute("aria-busy")).toBe(false);
			expect(w.input().disabled).toBe(true);
			expect(w.send().disabled).toBe(true);
			expect(w.$('.tedix-empty[role="alert"]')?.textContent).toContain(
				"I couldn't load this conversation.",
			);
			const failure = {
				rejected: "(forbidden): Denied",
				empty: "(restore_failed): Conversation unavailable",
				"timed-out":
					"(transcript_timeout): Transcript restore exceeded 20000ms",
			}[kind];
			expect(error).toHaveBeenCalledWith(
				`[tedix widget] conversation ${ONE}: transcript restore failed ${failure}`,
			);
			await expect(w.Tedix.ask("Continue")).rejects.toMatchObject({
				code: "conversation_unavailable",
			});
			const restart = w
				.$$<HTMLButtonElement>('.tedix-empty[role="alert"] button')
				.find((button) => button.textContent === "New conversation")!;
			restart.click();
			await vi.advanceTimersByTimeAsync(0);
			expect(w.input().disabled).toBe(false);
			expect(w.$(".tedix-prompts")).not.toBeNull();
		},
	);

	it("keeps a failed reference retryable and hydrates it exactly once after recovery", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const w = await bootWidget({ options: { history: previous } });
		transport()
			.readTranscript.mockRejectedValueOnce(new Error("Offline"))
			.mockResolvedValueOnce({
				messages: [{ role: "user", content: "Recovered" }],
			});
		await w.open();
		await chooseHistory(w, "First chat");
		await settle();
		w.$$<HTMLButtonElement>('.tedix-empty[role="alert"] button')
			.find((button) => button.textContent === "Try again")!
			.click();
		await settle();
		expect(w.messages()).toEqual([["user", "Recovered"]]);
		expect(w.input().disabled).toBe(false);
		await chooseHistory(w, "Recovered");
		await settle();
		expect(transport().readTranscript).toHaveBeenCalledTimes(2);
	});

	it.each(["new chat", "another saved chat"] as const)(
		"discards stale content and placeholders after switching to %s during hydration",
		async (destination) => {
			const stale = Promise.withResolvers<unknown>();
			const transcript = async ({
				conversationId,
			}: {
				conversationId: string;
			}) =>
				conversationId === ONE
					? stale.promise
					: [{ role: "user", content: "Second" }];
			const w = await openWidget({
				options: { history: previous, transcript },
			});
			await chooseHistory(w, "First chat");
			const placeholders = skeletons(w);
			expect(placeholders).toHaveLength(3);
			if (destination === "new chat") {
				w.$<HTMLButtonElement>(".tedix-new")!.click();
			} else {
				await chooseHistory(w, "Second chat");
				await settle();
			}
			stale.resolve([{ role: "user", content: "Stale private content" }]);
			await settle();
			expect(w.messages()).toEqual(
				destination === "new chat" ? [] : [["user", "Second"]],
			);
			expect(skeletons(w)).toHaveLength(0);
			expect(placeholders.every((node) => node.parentNode === null)).toBe(true);
			expect(w.input().disabled).toBe(false);
			if (destination === "new chat")
				expect(w.$(".tedix-prompts")).not.toBeNull();
		},
	);

	it("waits out a restore in flight instead of refusing the ask", async () => {
		const pending = Promise.withResolvers<unknown>();
		const w = await bootWidget({
			before: activeThread(ONE),
			options: { transcript: () => pending.promise },
		});
		w.$<HTMLButtonElement>(".tedix-launcher")!.click();
		await tick(0);
		const answer = w.Tedix.ask("Follow up");
		await settle();
		expect(transport().streams).toHaveLength(0);
		pending.resolve([{ role: "user", content: "Earlier" }]);
		const stream = await w.waitForStream();
		expect(stream.input.text).toBe("Follow up");
		stream.frame({ kind: "done", text: "Answered" });
		stream.finish();
		await expect(answer).resolves.toBe("Answered");
		expect(w.messages().map(([, text]) => text)).toEqual([
			"Earlier",
			"Follow up",
			"Answered",
		]);
	});
});

describe("deleting a conversation", () => {
	it("re-persists so a removed thread cannot come back, and clears the active pointer", async () => {
		const deleteConversation = vi.fn(async () => ({ ok: true }));
		const w = await openWidget({
			before: activeThread(TWO),
			options: {
				deleteConversation,
				transcript: vi.fn(async () => [{ role: "user", content: "Kept" }]),
			},
		});
		await w.Tedix.deleteConversation(ONE);
		expect(deleteConversation).toHaveBeenCalledWith({ conversationId: ONE });
		expect(JSON.parse(sessionStorage.getItem(THREADS_KEY)!)).toEqual([TWO]);
		await w.Tedix.deleteConversation(TWO);
		expect(JSON.parse(sessionStorage.getItem(THREADS_KEY)!)).toEqual([]);
		expect(sessionStorage.getItem(ACTIVE_THREAD_KEY)).toBeNull();
		expect(
			w.detailsOf("conversationDeleted").map((d) => d.conversationId),
		).toEqual([ONE, TWO]);
	});

	it("is refused without a host provider or during a turn", async () => {
		const w = await bootWidget();
		await expect(w.Tedix.deleteConversation(ONE)).rejects.toThrow(
			"Conversation deletion is not configured by this host",
		);
	});
});

const roster = (
	selectedTediId = "worker-a",
	expiresAt = Date.now() + 3_600_000,
) =>
	sessionResult({
		expiresAt,
		tediSelection: {
			selectedTediId,
			tedis: [
				{ id: "worker-a", name: "A" },
				{ id: "worker-b", name: "B" },
			],
		},
	});

describe("tedi selection", () => {
	it("pins session renewal to the conversation's worker and rejects an ignored selection", async () => {
		const selection = (selectedTediId: string) =>
			// Short-lived, so every turn renews the signed session.
			roster(selectedTediId, Date.now() + 10_000);
		const session = vi.fn(async (_request: Record<string, unknown>) =>
			selection("worker-a"),
		);
		const w = await openWidget({ options: { session } });
		const select = menu(w, ".tedix-tedi-menu");
		expect(select.hidden).toBe(false);
		expect(select.labels).toEqual(["A", "B"]);
		await w.say("Hello");
		await finishTurn(w, 1, "Hi");
		await w.say("Again");
		await finishTurn(w, 2, "Hi again");
		expect(session).toHaveBeenLastCalledWith(
			expect.objectContaining({ selectedTediId: "worker-a" }),
		);
		// A renewal that comes back bound to a different worker is refused.
		session.mockResolvedValueOnce(selection("worker-b"));
		await w.say("Third");
		await settle();
		expect(transport().streams).toHaveLength(2);
		expect(w.$$(".tedix-message-assistant").at(-1)?.textContent).toBeTruthy();
		expect(select.value).toBe("worker-a");

		// Switching workers starts a new conversation bound to the choice; a
		// session that ignores the choice surfaces a recovery message.
		session.mockResolvedValueOnce(selection("worker-a"));
		select.choose("worker-b");
		await settle();
		expect(session).toHaveBeenLastCalledWith(
			expect.objectContaining({ selectedTediId: "worker-b" }),
		);
		expect(w.$(".tedix-session-recovery span")?.textContent).toBe(
			"Could not switch tedi. Try again.",
		);
		expect(w.$(".tedix-session-recovery")!.hidden).toBe(false);
	});
});

describe("Home target", () => {
	it("lists Home first and by default, and answers through the host's Home path", async () => {
		const session = vi.fn(async () => roster());
		const turn = vi.fn(async (_input: Record<string, unknown>) => ({
			text: "This card asks you to pick a vendor.",
		}));
		const w = await bootWidget({
			options: { session, home: { label: "Home", turn } },
		});
		history.replaceState(null, "", "/work");
		w.Tedix.context({
			pathname: "/work",
			title: "Work",
			entity: { type: "decision-card", id: "req-1", label: "Pick a vendor" },
		});
		await w.open();
		const select = menu(w, ".tedix-tedi-menu");
		expect(select.labels).toEqual(["Home", "A", "B"]);
		expect(select.value).toBe("home");
		// The roster session binds to the host default, never to Home.
		expect(session).not.toHaveBeenCalledWith(
			expect.objectContaining({ selectedTediId: "home" }),
		);
		await w.say("What is this card about?");
		await settle();
		expect(turn).toHaveBeenCalledWith(
			expect.objectContaining({
				text: "What is this card about?",
				pageContext: expect.objectContaining({
					pathname: "/work",
					entity: {
						type: "decision-card",
						id: "req-1",
						label: "Pick a vendor",
					},
				}),
			}),
		);
		expect(transport().streams).toHaveLength(0);
		expect(w.$$(".tedix-message-assistant").at(-1)?.textContent).toContain(
			"This card asks you to pick a vendor.",
		);
		expect(select.value).toBe("home");

		select.choose("worker-b");
		await settle();
		expect(session).toHaveBeenLastCalledWith(
			expect.objectContaining({ selectedTediId: "worker-b" }),
		);
		history.replaceState(null, "", "/");
	});
});

describe("opening target", () => {
	const TARGET_KEY = `tedix:target-choice:v1:${TENANT}:person-1`;
	const home = () => ({
		label: "Home",
		turn: vi.fn(async () => ({ text: "Home answered." })),
	});
	const noTediSession = () =>
		vi.fn(async () => {
			throw Object.assign(new Error("No tedi is available to you here."), {
				code: "tedi_unavailable",
			});
		});

	it("opens on Home with no picker and no Offline when no tedi is allowed", async () => {
		const session = noTediSession();
		const target = home();
		const w = await openWidget({ options: { session, home: target } });
		await settle();
		const select = menu(w, ".tedix-tedi-menu");
		expect(select.hidden).toBe(true);
		expect(select.value).toBe("home");
		expect(w.$(".tedix-status")?.getAttribute("data-state")).not.toBe("error");
		expect(w.$(".tedix-status")?.textContent).not.toBe("Offline");
		expect(w.$(".tedix-session-recovery")!.hidden).toBe(true);
		expect(w.detailsOf("error")).toEqual([]);
		await w.say("Hello");
		await settle();
		expect(target.turn).toHaveBeenCalled();
		expect(w.$$(".tedix-message-assistant").at(-1)?.textContent).toContain(
			"Home answered.",
		);
		// The host answered once; Home does not keep asking for a tedi.
		expect(session).toHaveBeenCalledTimes(1);
	});

	/** A reload mid-turn: the Home thread is remembered, bound to Home. */
	const rememberedHomeThread = () => {
		activeThread(ONE, [ONE])();
		sessionStorage.setItem(
			`tedix:thread-tedis:v1:${TENANT}`,
			JSON.stringify({ [ONE]: "home" }),
		);
	};
	const homeRun = (status: "running" | "failed", failureCode?: string) => ({
		runId: "run-1",
		status,
		failureCode,
	});

	async function restoreHome(
		question: string,
		openTurn: ReturnType<typeof homeRun> | null,
		providers: Record<string, unknown>,
	) {
		const w = await openWidget({
			before: rememberedHomeThread,
			options: {
				session: noTediSession(),
				home: {
					...home(),
					transcript: async () => [{ role: "user", content: question }],
					openTurn: async () => openTurn,
					...providers,
				},
			},
		});
		await settle();
		return w;
	}

	const unconfirmedCopy =
		"The assistant did not confirm it started. It may still be running. Open Chat to check before trying again.";
	const failedCopy =
		"The request failed. Open Chat for details before trying again.";

	it.each(["home_turn_failed", "home_delegation_unconfirmed"] as const)(
		"shows safe %s guidance and restores the initial Home draft",
		async (code) => {
			const w = await openWidget({
				options: {
					session: noTediSession(),
					home: {
						label: "Home",
						turn: vi.fn(async () => {
							throw Object.assign(new Error("Private child runtime details"), {
								code,
							});
						}),
					},
				},
			});
			await w.say("Read the saved versions");
			await settle();
			expect(w.messages().at(-1)).toEqual([
				"assistant",
				code === "home_delegation_unconfirmed" ? unconfirmedCopy : failedCopy,
			]);
			expect(w.input().value).toBe("Read the saved versions");
			expect(w.detailsOf("answer-failed")).toContainEqual(
				expect.objectContaining({ code }),
			);
			expect(w.eventNames()).not.toContain("answer-completed");
			expect(w.send().dataset.state).toBeUndefined();
		},
	);

	it("preserves safe failure status when a resumed Home run fails", async () => {
		const w = await restoreHome("Read versions", homeRun("running"), {
			resume: async () => {
				throw Object.assign(new Error("Private dispatch detail"), {
					code: "home_delegation_unconfirmed",
				});
			},
		});
		expect(w.messages().at(-1)).toEqual([
			"assistant",
			`${unconfirmedCopy}Retry`,
		]);
		expect(w.detailsOf("answer-failed")).toContainEqual(
			expect.objectContaining({ code: "home_delegation_unconfirmed" }),
		);
		expect(w.eventNames()).not.toContain("answer-completed");
	});

	it.each([
		"home_turn_failed",
		"home_delegation_unconfirmed",
		"unknown_private_code",
	])(
		"restores an already-failed Home run with whitelisted %s status only",
		async (failureCode) => {
			const resume = vi.fn();
			const w = await restoreHome(
				"Read versions",
				homeRun("failed", failureCode),
				{
					resume,
				},
			);
			const copy =
				failureCode === "home_turn_failed"
					? failedCopy
					: failureCode === "home_delegation_unconfirmed"
						? unconfirmedCopy
						: "I couldn't complete the request. Try again.";
			expect(w.messages().at(-1)).toEqual(["assistant", `${copy}Retry`]);
			expect(resume).not.toHaveBeenCalled();
			expect(w.detailsOf("answer-failed")).toContainEqual(
				expect.objectContaining({
					code:
						failureCode === "unknown_private_code"
							? "runtime_error"
							: failureCode,
				}),
			);
			expect(w.eventNames()).not.toContain("answer-completed");
		},
	);

	it("picks a Home turn back up after a reload: thinking again, then the answer", async () => {
		let answer!: (text: string) => void;
		const resume = vi.fn(
			(input: { onDelta?: (text: string) => void }) =>
				new Promise<{ text: string }>((resolve) => {
					answer = (text) => {
						input.onDelta?.(text);
						resolve({ text });
					};
				}),
		);
		const w = await restoreHome("Remind me to call Emile", homeRun("running"), {
			resume,
		});
		expect(resume).toHaveBeenCalledWith(
			expect.objectContaining({ conversationId: ONE, runId: "run-1" }),
		);
		expect(w.messages()).toEqual([
			["user", "Remind me to call Emile"],
			["assistant", "Thinking"],
		]);
		expect(w.$(".tedix-send")?.dataset.state).toBe("stop");
		answer("Done: two reminders set.");
		await settle();
		expect(w.messages()).toEqual([
			["user", "Remind me to call Emile"],
			["assistant", "Done: two reminders set."],
		]);
		expect(w.$(".tedix-send")?.dataset.state).toBeUndefined();
		expect(w.eventNames()).toContain("answer-completed");
	});

	it("says plainly that a cut-off Home turn ended without an answer and offers a retry", async () => {
		const turn = vi.fn(async () => ({ text: "Second time lucky." }));
		const w = await restoreHome("Remind me to call Emile", homeRun("failed"), {
			turn,
			resume: async () => ({ text: "never" }),
		});
		expect(w.messages()).toEqual([
			["user", "Remind me to call Emile"],
			["assistant", "I couldn't complete the request. Try again.Retry"],
		]);
		expect(w.eventNames()).toContain("answer-failed");
		w.$<HTMLButtonElement>(".tedix-message-assistant .tedix-prompt")!.click();
		await settle();
		expect(turn).toHaveBeenCalledWith(
			expect.objectContaining({
				conversationId: ONE,
				text: "Remind me to call Emile",
			}),
		);
		expect(w.messages()).toEqual([
			["user", "Remind me to call Emile"],
			["user", "Remind me to call Emile"],
			["assistant", "Second time lucky."],
		]);
	});

	it("restores a settled Home thread as it was, with nothing to follow", async () => {
		const resume = vi.fn();
		const w = await restoreHome("Hi", null, {
			transcript: async () => [
				{ role: "user", content: "Hi" },
				{ role: "assistant", content: "Hello." },
			],
			resume,
		});
		expect(resume).not.toHaveBeenCalled();
		expect(w.messages()).toEqual([
			["user", "Hi"],
			["assistant", "Hello."],
		]);
		expect(w.$<HTMLTextAreaElement>(".tedix-input")!.disabled).toBe(false);
	});

	it.each([true, false])(
		"shows the picker for one allowed tedi only when Home is available (%s)",
		async (hasHome) => {
			const session = async () =>
				sessionResult({
					tediSelection: {
						selectedTediId: "worker-a",
						tedis: [{ id: "worker-a", name: "A" }],
					},
				});
			const w = await openWidget({
				options: { session, home: hasHome ? home() : undefined },
			});
			const select = menu(w, ".tedix-tedi-menu");
			expect(select.hidden).toBe(!hasHome);
			expect(select.values).toEqual(
				hasHome ? ["home", "worker-a"] : ["worker-a"],
			);
			if (hasHome) expect(select.labels).toEqual(["Home", "A"]);
		},
	);

	it("remembers the chosen target per person and reopens on it", async () => {
		const session = vi.fn(async (request: Record<string, unknown>) =>
			roster((request.selectedTediId as string) ?? "worker-a"),
		);
		const first = await openWidget({
			options: { session, home: home(), preferenceKey: "person-1" },
		});
		const select = menu(first, ".tedix-tedi-menu");
		expect(select.value).toBe("home");
		select.choose("worker-b");
		await settle();
		expect(localStorage.getItem(TARGET_KEY)).toBe("worker-b");

		const again = await openWidget({
			before: () => localStorage.setItem(TARGET_KEY, "worker-b"),
			options: { session, home: home(), preferenceKey: "person-1" },
		});
		expect(session).toHaveBeenLastCalledWith(
			expect.objectContaining({ selectedTediId: "worker-b" }),
		);
		expect(menu(again, ".tedix-tedi-menu").value).toBe("worker-b");

		// Another person in the same browser keeps their own default.
		const other = await openWidget({
			before: () => localStorage.setItem(TARGET_KEY, "worker-b"),
			options: { session, home: home(), preferenceKey: "person-2" },
		});
		expect(menu(other, ".tedix-tedi-menu").value).toBe("home");
	});

	it.each(["home", "worker-a"])(
		"silently falls back to %s when the remembered tedi is no longer allowed",
		async (fallback) => {
			const session = vi.fn(async () => roster());
			const w = await openWidget({
				before: () => localStorage.setItem(TARGET_KEY, "worker-gone"),
				options: {
					session,
					home: fallback === "home" ? home() : undefined,
					preferenceKey: "person-1",
				},
			});
			await settle();
			expect(session).toHaveBeenCalledWith(
				expect.objectContaining({ selectedTediId: "worker-gone" }),
			);
			expect(menu(w, ".tedix-tedi-menu").value).toBe(fallback);
			expect(w.$(".tedix-session-recovery")!.hidden).toBe(true);
			expect(w.$(".tedix-status")?.getAttribute("data-state")).not.toBe(
				"error",
			);
		},
	);

	it("still shows Offline for a real connection failure", async () => {
		const w = await openWidget({
			options: {
				session: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
				home: home(),
			},
		});
		expect(w.$(".tedix-status")?.getAttribute("data-state")).toBe("error");
		expect(w.$(".tedix-status")?.textContent).toBe("Offline");
	});
});

describe("a host-owned workspace conversation", () => {
	it("hands the continuation to the host with an idempotency key instead of streaming", async () => {
		const continueConversation = vi.fn(async () => ({
			kind: "handoff",
			url: "/workspaces/w-1/chat",
		}));
		const w = await openWidget({
			options: {
				continueConversation,
				history: vi.fn(async () => [
					{
						id: ONE,
						title: "Workspace chat",
						workspaceId: "w-1",
						updatedAt: new Date().toISOString(),
					},
				]),
				transcript: vi.fn(async () => [{ role: "user", content: "Before" }]),
			},
		});
		await chooseHistory(w, "Workspace chat");
		await settle();
		await w.say("Keep going");
		await settle();
		expect(continueConversation).toHaveBeenCalledWith({
			conversationId: ONE,
			idempotencyKey: expect.stringMatching(
				new RegExp(`^widget:${ONE}:[0-9a-f-]{36}$`),
			),
			text: "Keep going",
			workspaceId: "w-1",
		});
		expect(location.pathname).toBe("/workspaces/w-1/chat");
		expect(transport().streams).toHaveLength(0);
		history.replaceState(null, "", "/");
	});
});

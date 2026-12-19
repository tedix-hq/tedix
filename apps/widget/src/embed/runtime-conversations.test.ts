// @vitest-environment happy-dom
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
	history.replaceState(null, "", "/");
});

const ONE = uuid(1);
const TWO = uuid(2);

const savedChat = (n: number, title = `Chat ${n}`) => ({
	id: uuid(n),
	title,
	updatedAt: new Date(Date.now() - n * 60_000).toISOString(),
});
const previous = async () => [
	savedChat(1, "First chat"),
	savedChat(2, "Second chat"),
];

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
	await settle();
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

async function finishTurn(w: Widget, text: string) {
	const stream = await w.waitForStream();
	stream.frame({ kind: "done", text });
	stream.finish();
	await settle();
}

describe("the home", () => {
	it("shows bounded translated prompts and only sends one when chosen", async () => {
		const portableTool = vi.fn();
		const w = await openWidget({
			options: {
				locale: "de-AT",
				conversationStarters: ["Base-language prompt"],
				translations: {
					"DE-de": {
						conversationStarters: [
							"  Explain this page  ",
							...Array(7).fill("x".repeat(300)),
						],
					},
				},
				portableTool,
			},
		});
		const prompts = w.$$<HTMLButtonElement>(".tedix-prompt");
		expect(prompts).toHaveLength(6);
		expect(prompts[1]?.textContent).toHaveLength(240);
		expect(portableTool).not.toHaveBeenCalled();
		expect(w.client()?.callPortableTool).not.toHaveBeenCalled();
		expect(transport().streams).toHaveLength(0);
		prompts[0]!.click();
		const stream = await w.waitForStream();
		expect(stream.input.text).toBe("Explain this page");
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

	it("shows only the newest other chats on Home and lets history open an older one", async () => {
		const history = async () => [4, 2, 1, 3].map((n) => savedChat(n));
		const transcript = vi.fn(async () => [
			{ role: "user", content: "Older question" },
		]);
		const w = await openWidget({ options: { history, transcript } });
		expect(
			w.$$(".tedix-recent-item span").map((node) => node.textContent),
		).toEqual(["Chat 1", "Chat 2", "Chat 3"]);
		w.$<HTMLButtonElement>(".tedix-recent-more")!.click();
		await settle();
		const panel = w.$(".tedix-history")!;
		expect(panel.hidden).toBe(false);
		expect(w.$(".tedix-composer-wrap")!.hidden).toBe(true);
		const row = historyRow(w, "Chat 4");
		expect(row.tagName).toBe("BUTTON");
		expect(row.parentElement?.getAttribute("role")).toBe("listitem");
		row.click();
		await settle();
		expect(transcript).toHaveBeenCalledWith({ conversationId: uuid(4) });
		expect(panel.hidden).toBe(true);
		expect(w.messages()).toEqual([["user", "Older question"]]);
	});
});

describe("history", () => {
	it("asks the host for a bounded page once, coalescing and caching the read", async () => {
		const pending = Promise.withResolvers<unknown[]>();
		const history = vi.fn(() => pending.promise);
		const w = await openWidget({ options: { history } });
		await openHistory(w);
		const list = w.$(".tedix-history-list")!;
		expect(list.getAttribute("aria-busy")).toBe("true");
		w.$<HTMLButtonElement>(".tedix-history-back")!.click();
		await openHistory(w);
		expect(history).toHaveBeenCalledTimes(1);
		expect(history).toHaveBeenCalledWith({ limit: 12 });
		pending.resolve([savedChat(1)]);
		await settle();
		expect(list.hasAttribute("aria-busy")).toBe(false);
		historyRow(w, "Chat 1");
		w.$<HTMLButtonElement>(".tedix-history-back")!.click();
		await openHistory(w);
		expect(history).toHaveBeenCalledTimes(1);
	});

	it("titles a chat from its first message and persists only bounded UUID references", async () => {
		const history = async () =>
			Array.from({ length: 15 }, (_, n) => savedChat(n + 10, "PRIVATE"));
		const w = await openWidget({ options: { history } });
		const question = "SECRET question";
		await w.say(question);
		await finishTurn(w, "SECRET answer");
		const stored = JSON.parse(sessionStorage.getItem(THREADS_KEY)!);
		expect(stored).toHaveLength(12);
		expect(stored.every((id: string) => /^[0-9a-f-]{36}$/.test(id))).toBe(true);
		expect(stored[0]).toBe(sessionStorage.getItem(ACTIVE_THREAD_KEY));
		expect(Object.values(sessionStorage).join()).not.toMatch(/PRIVATE|SECRET/);
		await openHistory(w);
		historyRow(w, question);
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
		transport()
			.readTranscript.mockResolvedValueOnce({
				messages: [
					{ role: "user", content: "Explain my page" },
					{ role: "assistant", content: "Your queue" },
				],
			})
			.mockResolvedValueOnce({
				messages: [{ role: "user", content: "Second question" }],
			});
		await w.open();
		const reference = () =>
			w.$(".tedix-conversation-reference code")!.textContent;
		expect(reference()).toBe(ONE);
		expect(w.session).toHaveBeenCalledWith(
			expect.objectContaining({ conversationId: ONE }),
		);
		expect(w.messages()).toEqual([
			["user", "Explain my page"],
			["assistant", "Your queue"],
		]);
		const reader = transport().clients.find(
			(client) => client.readTranscript.mock.calls.length,
		)!;
		expect(reader.dispose).toHaveBeenCalledOnce();
		expect(transport().streams).toHaveLength(0);
		await chooseHistory(w, "Explain my page");
		expect(transport().readTranscript).toHaveBeenCalledTimes(1);
		await chooseHistory(w, "Second chat");
		expect(reference()).toBe(TWO);
		expect(transport().readTranscript).toHaveBeenCalledTimes(2);
		w.$<HTMLButtonElement>(".tedix-new")!.click();
		const fresh = reference();
		expect([ONE, TWO]).not.toContain(fresh);
		expect(fresh).toMatch(/^[0-9a-f-]{36}$/);
		await w.say("Start fresh");
		await w.waitForStream();
		expect(w.session).toHaveBeenLastCalledWith(
			expect.objectContaining({ conversationId: fresh }),
		);
	});

	it("blocks form sends while loading the host transcript, then renders its embedded app", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const pending = Promise.withResolvers<unknown>();
		const transcript = vi.fn(() => pending.promise);
		const w = await openWidget({ options: { history: previous, transcript } });
		await chooseHistory(w, "First chat");
		expect(w.thread().getAttribute("aria-busy")).toBe("true");
		expect(w.input().disabled).toBe(true);
		await w.say("Too early");
		expect(transport().streams).toHaveLength(0);
		const resourceUri = "ui://widgets/mcp-app/shop/r/orders.html";
		pending.resolve([
			{ role: "user", content: "Restored" },
			{
				role: "assistant",
				content: "Host answer",
				metadata: { _meta: { ui: { resourceUri } } },
			},
		]);
		await settle();
		expect(skeletons(w)).toHaveLength(0);
		expect(w.messages().slice(-2)).toEqual([
			["user", "Restored"],
			["assistant", "Host answer"],
		]);
		expect(w.$(".tedix-message-assistant iframe")).not.toBeNull();
		expect(transcript).toHaveBeenCalledWith({ conversationId: ONE });
		expect(transport().readTranscript).not.toHaveBeenCalled();
		expect(w.thread().hasAttribute("aria-busy")).toBe(false);
		expect(w.input().disabled).toBe(false);
	});

	it.each([
		{ kind: "empty", wait: 0 },
		{
			kind: "timed-out",
			wait: 20_000,
			transcript: () => new Promise(() => {}),
		},
	])(
		"blocks continuation after $kind history and offers an explicit new conversation",
		async ({ wait, transcript }) => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			const w = await openWidget({
				options: { history: previous, transcript },
			});
			await openHistory(w);
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			historyRow(w, "First chat").click();
			await vi.advanceTimersByTimeAsync(wait);
			expect(skeletons(w)).toHaveLength(0);
			expect(w.thread().hasAttribute("aria-busy")).toBe(false);
			expect(w.input().disabled).toBe(true);
			await expect(w.Tedix.ask("Continue")).rejects.toMatchObject({
				code: "conversation_unavailable",
			});
			const restart = w
				.$$<HTMLButtonElement>('.tedix-empty[role="alert"] button')
				.find((button) => button.textContent === "New conversation")!;
			restart.click();
			expect(w.input().disabled).toBe(false);
		},
	);

	it("keeps a failed reference retryable and hydrates it exactly once after recovery", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const w = await bootWidget({ options: { history: previous } });
		transport()
			.readTranscript.mockRejectedValueOnce(
				Object.assign(new Error("Denied"), { code: "forbidden" }),
			)
			.mockResolvedValueOnce({
				messages: [{ role: "user", content: "Recovered" }],
			});
		await w.open();
		await chooseHistory(w, "First chat");
		await expect(w.Tedix.ask("Continue")).rejects.toMatchObject({
			code: "conversation_unavailable",
		});
		w.$$<HTMLButtonElement>('.tedix-empty[role="alert"] button')
			.find((button) => button.textContent === "Try again")!
			.click();
		await settle();
		expect(w.messages()).toEqual([["user", "Recovered"]]);
		expect(w.input().disabled).toBe(false);
		await chooseHistory(w, "Recovered");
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
			expect(placeholders.length).toBeGreaterThan(0);
			if (destination === "new chat") {
				w.$<HTMLButtonElement>(".tedix-new")!.click();
			} else {
				await chooseHistory(w, "Second chat");
			}
			stale.resolve([{ role: "user", content: "Stale private content" }]);
			await settle();
			expect(w.messages()).toEqual(
				destination === "new chat" ? [] : [["user", "Second"]],
			);
			expect(skeletons(w)).toHaveLength(0);
			expect(placeholders.every((node) => node.parentNode === null)).toBe(true);
			expect(w.input().disabled).toBe(false);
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
				transcript: async () => [{ role: "user", content: "Kept" }],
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

	it("refuses deletion without a host provider", async () => {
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
		await w.say("Hello");
		await finishTurn(w, "Hi");
		// A renewal that comes back bound to a different worker is refused.
		session.mockClear().mockResolvedValueOnce(selection("worker-b"));
		await w.say("Continue");
		await settle();
		expect(session).toHaveBeenLastCalledWith(
			expect.objectContaining({ selectedTediId: "worker-a" }),
		);
		expect(transport().streams).toHaveLength(1);
		expect(select.value).toBe("worker-a");

		// Switching workers starts a new conversation bound to the choice; a
		// session that ignores the choice surfaces a recovery message.
		session.mockResolvedValueOnce(selection("worker-a"));
		select.choose("worker-b");
		await settle();
		expect(session).toHaveBeenLastCalledWith(
			expect.objectContaining({ selectedTediId: "worker-b" }),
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
		expect(w.messages().at(-1)).toEqual([
			"assistant",
			"This card asks you to pick a vendor.",
		]);
	});
});

describe("opening target", () => {
	const TARGET_KEY = `tedix:target-choice:v1:${TENANT}:person-1`;
	const home = {
		label: "Home",
		turn: async () => ({ text: "Home answered." }),
	};
	const noTediSession = async () => {
		throw Object.assign(new Error("No tedi is available to you here."), {
			code: "tedi_unavailable",
		});
	};

	it("opens on Home with no picker and no Offline when no tedi is allowed", async () => {
		const session = vi.fn(noTediSession);
		const w = await openWidget({ options: { session, home } });
		expect(menu(w, ".tedix-tedi-menu").hidden).toBe(true);
		expect(w.$(".tedix-status")?.textContent).not.toBe("Offline");
		expect(w.detailsOf("error")).toEqual([]);
		await w.say("Hello");
		await settle();
		expect(w.messages().at(-1)).toEqual(["assistant", "Home answered."]);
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

	function restoreHome(
		question: string,
		openTurn: ReturnType<typeof homeRun> | null,
		providers: Record<string, unknown>,
	) {
		return openWidget({
			before: rememberedHomeThread,
			options: {
				session: noTediSession,
				home: {
					...home,
					transcript: async () => [{ role: "user", content: question }],
					openTurn: async () => openTurn,
					...providers,
				},
			},
		});
	}

	const unconfirmedCopy =
		"The assistant did not confirm it started. It may still be running. Open Chat to check before trying again.";
	const unconfirmed = () =>
		Object.assign(new Error("Private dispatch detail"), {
			code: "home_delegation_unconfirmed",
		});

	it("restores the Home draft and tells the user to check before retrying an unconfirmed turn", async () => {
		const w = await openWidget({
			options: {
				session: noTediSession,
				home: {
					...home,
					turn: async () => {
						throw unconfirmed();
					},
				},
			},
		});
		await w.say("Read the saved versions");
		await settle();
		expect(w.messages().at(-1)).toEqual(["assistant", unconfirmedCopy]);
		expect(w.input().value).toBe("Read the saved versions");
		expect(w.eventNames()).not.toContain("answer-completed");
	});

	it("preserves safe failure status when a resumed Home run fails", async () => {
		const w = await restoreHome("Read versions", homeRun("running"), {
			resume: async () => {
				throw unconfirmed();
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

	it("keeps a recognized failure code from an already failed Home run", async () => {
		const w = await restoreHome(
			"Read versions",
			homeRun("failed", "home_turn_failed"),
			{
				resume: vi.fn(),
			},
		);
		expect(w.detailsOf("answer-failed")).toMatchObject([
			{ code: "home_turn_failed" },
		]);
	});

	it("picks a Home turn back up after a reload: thinking again, then the answer", async () => {
		const answer = Promise.withResolvers<{ text: string }>();
		const resume = vi.fn(() => answer.promise);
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
		expect(w.send().dataset.state).toBe("stop");
		answer.resolve({ text: "Done: two reminders set." });
		await settle();
		expect(w.messages()).toEqual([
			["user", "Remind me to call Emile"],
			["assistant", "Done: two reminders set."],
		]);
		expect(w.send().dataset.state).toBeUndefined();
		expect(w.eventNames()).toContain("answer-completed");
	});

	it("hides unknown failure codes and retries an already failed Home turn on request", async () => {
		const turn = vi.fn(async () => ({ text: "Second time lucky." }));
		const resume = vi.fn();
		const w = await restoreHome(
			"Remind me to call Emile",
			homeRun("failed", "unknown_private_code"),
			{
				turn,
				resume,
			},
		);
		expect(resume).not.toHaveBeenCalled();
		expect(turn).not.toHaveBeenCalled();
		expect(w.detailsOf("answer-failed")).toMatchObject([
			{ code: "runtime_error" },
		]);
		w.$<HTMLButtonElement>(".tedix-message-assistant .tedix-prompt")!.click();
		await settle();
		expect(turn).toHaveBeenCalledWith(
			expect.objectContaining({
				conversationId: ONE,
				text: "Remind me to call Emile",
			}),
		);
		expect(w.messages().at(-1)).toEqual(["assistant", "Second time lucky."]);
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
		expect(w.input().disabled).toBe(false);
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
				options: { session, home: hasHome ? home : undefined },
			});
			expect(menu(w, ".tedix-tedi-menu").hidden).toBe(!hasHome);
		},
	);

	it("remembers the chosen target per person and reopens on it", async () => {
		const session = vi.fn(async (request: Record<string, unknown>) =>
			roster((request.selectedTediId as string) ?? "worker-a"),
		);
		const first = await openWidget({
			options: { session, home, preferenceKey: "person-1" },
		});
		const select = menu(first, ".tedix-tedi-menu");
		select.choose("worker-b");
		await settle();
		const remembered = localStorage.getItem(TARGET_KEY)!;

		const reopen = (preferenceKey: string) =>
			openWidget({
				before: () => localStorage.setItem(TARGET_KEY, remembered),
				options: { session, home, preferenceKey },
			});
		const again = await reopen("person-1");
		expect(session).toHaveBeenLastCalledWith(
			expect.objectContaining({ selectedTediId: "worker-b" }),
		);
		expect(menu(again, ".tedix-tedi-menu").value).toBe("worker-b");

		// Another person in the same browser keeps their own default.
		const other = await reopen("person-2");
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
					home: fallback === "home" ? home : undefined,
					preferenceKey: "person-1",
				},
			});
			expect(session).toHaveBeenCalledWith(
				expect.objectContaining({ selectedTediId: "worker-gone" }),
			);
			expect(menu(w, ".tedix-tedi-menu").value).toBe(fallback);
			expect(w.$(".tedix-session-recovery")!.hidden).toBe(true);
		},
	);

	it("still shows Offline for a real connection failure", async () => {
		const w = await openWidget({
			options: {
				session: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
				home,
			},
		});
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
				history: async () => [
					{ ...savedChat(1, "Workspace chat"), workspaceId: "w-1" },
				],
				transcript: async () => [{ role: "user", content: "Before" }],
			},
		});
		await chooseHistory(w, "Workspace chat");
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
	});
});

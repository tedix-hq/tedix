import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { readWorkspaceChatDraft } from "@/lib/workspace-chat-draft";
import type { WorkspaceChatLedgerEvent } from "@/lib/workspace-chat-protocol";
import { fakeWorkspaceChatClient } from "./workspace-chat-test-client";

vi.mock("@/lib/workspace-chat-notify", async (original) => ({
	...(await original<typeof import("@/lib/workspace-chat-notify")>()),
	notifyChatPosted: vi.fn(),
}));
vi.mock("@/lib/use-chat-model-preference", async (original) => ({
	...(await original<typeof import("@/lib/use-chat-model-preference")>()),
	useChatModelPreference: () => ({
		modelRef: null,
		settled: true,
		save: () => {},
	}),
}));
const readRoster = vi.hoisted(() => vi.fn());
vi.mock("@/lib/query-options/tedis", async (original) => {
	const options = await original<typeof import("@/lib/query-options/tedis")>();
	return {
		...options,
		tediRosterQueryOptions: (
			...input: Parameters<typeof options.tediRosterQueryOptions>
		) => ({
			...options.tediRosterQueryOptions(...input),
			queryFn: readRoster,
		}),
	};
});
import { composerFormattingSetting } from "@/lib/browser-setting";
import { WorkspaceChat } from "./workspace-chat";
import { CHAT_FILE_LIMIT } from "./workspace-chat-attach";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function fakeClient(conversationId: string) {
	const fake = fakeWorkspaceChatClient(conversationId);
	let sends = 0;
	fake.client.sendTurn = (input) => {
		fake.calls.push(["sendTurn", input.text]);
		return `sent-${++sends}`;
	};
	return fake;
}

const at = (seconds: number) =>
	new Date(Date.UTC(2026, 10, 18, 12, 0, seconds)).toISOString();
const started: WorkspaceChatLedgerEvent = {
	seq: 1,
	at: at(0),
	conversationId: "c1",
	type: "turn.started",
	turnId: "t1",
	text: "Total the invoices",
	authorId: "p",
	authorKind: "person",
};
const message = (
	type: "message.queued" | "message.read" | "message.returned",
	seq: number,
	messageId: string,
	text: string,
): Extract<WorkspaceChatLedgerEvent, { type: typeof type }> => ({
	seq,
	at: at(seq),
	conversationId: "c1",
	type,
	turnId: "t1",
	messageId,
	text,
	authorId: "p",
	authorKind: "person",
});
const updated = (
	queued: ReturnType<typeof message>,
	seq: number,
	state: { next?: boolean; editing?: true; text?: string },
): WorkspaceChatLedgerEvent => ({
	...queued,
	type: "message.queue_updated",
	seq,
	at: at(seq),
	queuedAt: queued.at,
	queuedSeq: queued.seq,
	next: false,
	...state,
});
const stoppedTurn: WorkspaceChatLedgerEvent = {
	seq: 90,
	at: at(50),
	conversationId: "c1",
	type: "turn.finished",
	turnId: "t1",
	status: "cancelled",
	durationMs: 1000,
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	// These drive the plain field; the formatted one has its own test.
	composerFormattingSetting.set("off");
	window.sessionStorage.clear();
	readRoster.mockReset().mockReturnValue(new Promise(() => {}));
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

function mount(
	fake: ReturnType<typeof fakeClient>,
	props: { loadingRecipient?: boolean } = {},
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	act(() => {
		root.render(
			<QueryClientProvider client={queryClient}>
				<WorkspaceChat
					conversationId="c1"
					createClient={fake.createClient}
					listOpen={false}
					onOpenList={() => {}}
					onSelectConversation={() => {}}
					workspaceId="ws-1"
					{...props}
				/>
			</QueryClientProvider>,
		);
	});
}

const textarea = () => host.querySelector("textarea")!;
function type(text: string) {
	act(() => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(textarea(), text);
		textarea().dispatchEvent(new Event("input", { bubbles: true }));
	});
}
const button = (name: string) =>
	host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const queuedRow = () =>
	host.querySelector('[data-testid="workspace-chat-queued-message"]');

function pressComposerKey(key: string, options: KeyboardEventInit = {}) {
	act(() =>
		textarea().dispatchEvent(
			new KeyboardEvent("keydown", {
				key,
				bubbles: true,
				cancelable: true,
				...options,
			}),
		),
	);
}

describe("a mention sent before the list of agents has loaded", () => {
	const enter = () =>
		act(() =>
			textarea().dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}),
			),
		);
	const mountAndRecord = () => {
		const fake = fakeWorkspaceChatClient("c1");
		mount(fake);
		return fake.calls;
	};

	it("waits for the list, then goes to the agent it names, before later messages", async () => {
		let loaded!: (roster: unknown) => void;
		readRoster.mockReturnValue(new Promise((resolve) => (loaded = resolve)));
		const calls = mountAndRecord();
		type("@CTO what changed?");
		enter();
		type("Thanks");
		enter();
		expect(textarea().value).toBe("");
		await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
		expect(calls).toEqual([]);
		expect(host.textContent).toContain("Your message goes out as soon as");

		await act(async () =>
			loaded({
				data: [
					{ id: "cto", name: "CTO", status: "active", scope: "organization" },
				],
			}),
		);
		await vi.waitFor(() =>
			expect(calls).toEqual([
				[
					"sendTurn",
					expect.objectContaining({
						text: "@CTO what changed?",
						tediId: "cto",
					}),
				],
			]),
		);
	});

	it("comes back to the box when the list fails, and a second send reads it again", async () => {
		let fail!: (error: Error) => void;
		readRoster.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
		const calls = mountAndRecord();
		type("@CTO what changed?");
		enter();
		expect(textarea().value).toBe("");
		await act(async () => fail(new Error("offline")));
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(textarea().value).toBe("@CTO what changed?");
		});
		expect(calls).toEqual([]);

		readRoster.mockResolvedValue({
			data: [
				{ id: "cto", name: "CTO", status: "active", scope: "organization" },
			],
		});
		enter();
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(calls).toEqual([
				["sendTurn", expect.objectContaining({ tediId: "cto" })],
			]);
		});
	});
});

it("takes a message typed while the recipient loads and sends it once known", async () => {
	const fake = fakeWorkspaceChatClient("c1");
	mount(fake, { loadingRecipient: true });
	expect(textarea().disabled).toBe(false);
	type("hello early");
	act(() =>
		textarea().dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		),
	);
	expect(fake.calls).toEqual([]);
	expect(host.textContent).toContain("Your message goes out as soon as");

	mount(fake, { loadingRecipient: false });
	await vi.waitFor(() =>
		expect(fake.calls).toEqual([
			["sendTurn", expect.objectContaining({ text: "hello early" })],
		]),
	);
});

describe("messages sent while the agent works", () => {
	it("submits a second Enter independently before the first send is echoed", () => {
		const fake = fakeClient("c1");
		mount(fake);
		act(() => fake.feed([started]));
		const enter = () =>
			act(() =>
				textarea().dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "Enter",
						bubbles: true,
						cancelable: true,
					}),
				),
			);
		type("First follow-up");
		enter();
		expect(textarea().value).toBe("");
		type("Second follow-up");
		enter();
		expect(textarea().value).toBe("");
		type("Still typing");

		act(() =>
			fake.feed([message("message.queued", 2, "sent-1", "First follow-up")]),
		);
		expect(fake.calls).toEqual([
			["sendTurn", "First follow-up"],
			["sendTurn", "Second follow-up"],
		]);
		act(() =>
			fake.feed([message("message.queued", 3, "sent-2", "Second follow-up")]),
		);
		expect(textarea().value).toBe("Still typing");
	});

	it("Stop puts unread messages back into the composer", () => {
		const fake = fakeClient("c1");
		mount(fake);
		act(() => fake.feed([started]));
		type("Use euros");
		act(() => button("Send")!.click());
		act(() => fake.feed([message("message.queued", 2, "sent-1", "Use euros")]));
		type("And round to cents");
		act(() => button("Send")!.click());
		act(() =>
			fake.feed([message("message.queued", 3, "sent-2", "And round to cents")]),
		);
		// The agent read the first one before Stop; only the second comes back.
		act(() => fake.feed([message("message.read", 4, "sent-1", "Use euros")]));
		expect(queuedRow()?.textContent).toContain("And round to cents");

		act(() => button("Stop")!.click());
		expect(fake.calls.at(-1)).toEqual(["cancelTurn", "t1"]);
		act(() =>
			fake.feed([
				message("message.returned", 5, "sent-2", "And round to cents"),
				stoppedTurn,
			]),
		);
		expect(textarea().value).toBe("And round to cents");
		expect(queuedRow()).toBeNull();
		expect(readWorkspaceChatDraft("ws-1", "c1")).toBe("And round to cents");
	});

	it("edits the latest owned follow-up from an empty box and sends the oldest waiting one without sending the draft", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const oldest = {
			...message("message.queued", 2, "oldest", "Use euros"),
			delivery: "queue" as const,
		};
		const latest = {
			...message("message.queued", 3, "latest", "Round to cents"),
			delivery: "queue" as const,
		};
		const other = {
			...message("message.queued", 4, "other", "Use pounds"),
			authorId: "other",
		};
		act(() => {
			fake.set({
				state: { ...fake.client.getSnapshot().state, viewerId: "p" },
			});
			fake.feed([
				started,
				oldest,
				latest,
				other,
				updated(latest, 5, { next: true }),
			]);
		});
		type("Keep this draft");
		pressComposerKey("ArrowUp", { altKey: true });
		expect(fake.calls).toEqual([]);
		pressComposerKey("Enter", { metaKey: true, shiftKey: true });
		expect(textarea().value).toBe("Keep this draft");
		type("");
		pressComposerKey("ArrowUp", { altKey: true, isComposing: true });
		pressComposerKey("ArrowUp", { altKey: true });
		expect(fake.calls).toEqual([
			["changeQueuedMessage", { action: "send_next", messageId: "oldest" }],
			["changeQueuedMessage", { action: "begin_edit", messageId: "latest" }],
		]);
	});

	it("gives Escape to an open dialog before stopping a reply and ignores repeated stops", () => {
		const fake = fakeClient("c1");
		mount(fake);
		act(() => fake.feed([started]));
		type("Keep this draft");
		const box = host.querySelector("form[data-slot=chat-message-box]")!;
		vi.spyOn(box, "getClientRects").mockReturnValue([
			new DOMRect(),
		] as unknown as DOMRectList);
		const dialog = host.appendChild(document.createElement("div"));
		dialog.setAttribute("role", "dialog");
		dialog.style.visibility = "visible";
		vi.spyOn(dialog, "getClientRects").mockReturnValue([
			new DOMRect(),
		] as unknown as DOMRectList);
		pressComposerKey("Escape");
		expect(fake.calls).toEqual([]);
		dialog.remove();
		pressComposerKey("Escape", { isComposing: true });
		pressComposerKey("Escape");
		pressComposerKey("Escape");
		expect(fake.calls).toEqual([["cancelTurn", "t1"]]);
		expect(textarea().value).toBe("Keep this draft");
	});

	it("Stop restores shared attachments once before applying the file limit", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const files = Array.from({ length: CHAT_FILE_LIMIT + 1 }, (_, index) => ({
			outputId: `file-${index}`,
			title: `Invoice ${index}`,
			revision: 1,
			revisionId: `revision-${index}`,
		}));
		const first = {
			...message("message.queued", 2, "follow-up-1", "Use euros"),
			attachments: files.slice(0, 2),
		};
		const second = {
			...message("message.queued", 3, "follow-up-2", "And round to cents"),
			attachments: files.slice(1),
		};
		act(() => fake.feed([started, first, second]));

		act(() => button("Stop")!.click());
		act(() =>
			fake.feed([
				{ ...first, type: "message.returned", seq: 4 },
				{ ...second, type: "message.returned", seq: 5 },
				stoppedTurn,
			]),
		);

		expect(host.textContent).toContain(`Not added: ${files.at(-1)!.title}`);
		act(() =>
			[...host.querySelectorAll("button")]
				.find(
					(control) =>
						control.textContent?.trim() === `${CHAT_FILE_LIMIT} files`,
				)!
				.click(),
		);
		const restored = host.querySelectorAll(
			'[aria-label="Files added to this message"] button[aria-label^="Remove "]',
		);
		expect(
			[...restored].map((chip) => chip.getAttribute("aria-label")),
		).toEqual(
			files.slice(0, CHAT_FILE_LIMIT).map((file) => `Remove ${file.title}`),
		);
	});

	it("shows follow-ups at the end of the transcript and handles their actions once per press", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const file = {
			outputId: "file-1",
			title: "Rates.csv",
			revision: 1,
			revisionId: "revision-1",
		};
		const euros = message("message.queued", 2, "m1", "Use euros");
		const rates = {
			...message("message.queued", 3, "m2", "Use these rates"),
			attachments: [file],
			delivery: "queue" as const,
		};
		const cents = message("message.queued", 4, "m3", "Round to cents");
		act(() => {
			fake.set({
				state: { ...fake.client.getSnapshot().state, viewerId: "p" },
			});
			fake.feed([started, euros, rates, cents]);
		});
		const tray = () =>
			host.querySelector('[data-testid="workspace-chat-follow-ups"]')!;
		const rows = () =>
			[
				...tray().querySelectorAll(
					'[data-testid="workspace-chat-queued-message"]',
				),
			].map((row) => row.textContent);
		const changes = () =>
			fake.calls
				.filter(([call]) => call === "changeQueuedMessage")
				.map(([, change]) => change);

		expect(tray().parentElement).toBe(
			host.querySelector(".workspace-chat-thread"),
		);
		expect(rows()).toHaveLength(3);
		expect(rows()[0]).toContain("Use euros");
		expect(rows()[0]).toContain("Steer");
		expect(rows()[1]).not.toContain("Steer");

		// A second press before the workspace answers sends nothing.
		press("Move to front: Use these rates");
		press("Move to front: Use these rates");
		press("Remove follow-up: Use these rates");
		expect(changes()).toEqual([{ action: "move_next", messageId: "m2" }]);
		act(() => fake.feed([updated(rates, 5, { next: true })]));
		expect(rows()[0]).toContain("Use these rates");
		expect(rows()[0]).not.toContain("Steer");
		expect(rows()[1]).toContain("Use euros");

		press("Send now: Use these rates");
		const steeredRates = { ...rates, delivery: undefined };
		act(() => fake.feed([updated(steeredRates, 6, { next: true })]));
		expect(rows()[0]).toContain("Steer");

		press("Edit follow-up: Use these rates");
		act(() => fake.feed([updated(steeredRates, 7, { editing: true })]));
		expect(rows()[0]).toContain("Use euros");
		expect(rows()[1]).toContain("Editing");
		act(() =>
			fake.feed([updated(steeredRates, 8, { text: "Use today's rates" })]),
		);
		expect(rows()[1]).toContain("Use today's rates");
		expect(rows()[1]).toContain("Rates.csv");

		press("Remove follow-up: Use euros");
		act(() =>
			fake.feed([
				{
					type: "message.queue_removed",
					seq: 9,
					at: at(9),
					conversationId: "c1",
					turnId: "t1",
					messageId: "m1",
				},
			]),
		);
		expect(rows()).toHaveLength(2);
		expect(tray().textContent).not.toContain("Use euros");
		expect(changes()).toEqual([
			{ action: "move_next", messageId: "m2" },
			{ action: "send_next", messageId: "m2" },
			{ action: "begin_edit", messageId: "m2" },
			{ action: "remove", messageId: "m1" },
		]);
	});

	it("says what is unsent offline and what the agent picked up", () => {
		const fake = fakeClient("c1");
		mount(fake);
		const euros = message("message.queued", 2, "m1", "Use euros");
		act(() => {
			fake.set({
				state: { ...fake.client.getSnapshot().state, viewerId: "p" },
			});
			fake.feed([started, euros]);
		});
		const status = () =>
			[...host.querySelectorAll('.sr-only[role="status"]')]
				.map((region) => region.textContent)
				.join(" ");
		press("Remove follow-up: Use euros");
		act(() =>
			fake.set({
				connection: { phase: "reconnecting", attempt: 1, nextTryAt: 0 },
			}),
		);
		expect(button("Remove follow-up: Use euros")!.disabled).toBe(true);
		expect(status()).toContain("Offline.");
		for (const text of ["Round to cents", "Add a total"]) {
			type(text);
			act(() => button("Send")!.click());
		}
		// The first is with the client; the composer still holds the second.
		expect(status()).toContain("1 follow-up not sent yet");

		// The lost press never got an answer, so it can be made again.
		act(() => fake.set({ connection: { phase: "open", since: 1 } }));
		expect(button("Remove follow-up: Use euros")!.disabled).toBe(false);
		act(() => fake.feed([message("message.read", 3, "m1", "Use euros")]));
		expect(queuedRow()).toBeNull();
		expect(status()).toContain("Picked up: “Use euros”");
	});
});

function press(name: string) {
	act(() => button(name)!.click());
}

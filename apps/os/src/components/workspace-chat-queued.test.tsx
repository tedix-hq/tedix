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
	window.sessionStorage.clear();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

function mount(fake: ReturnType<typeof fakeClient>) {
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
			attachments: files.slice(0, 1),
		};
		const second = {
			...message("message.queued", 3, "follow-up-2", "And round to cents"),
			attachments: files,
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

		const restored = host.querySelectorAll(
			'[aria-label="Files added to this message"] button[aria-label^="Remove "]',
		);
		expect(
			[...restored].map((chip) => chip.getAttribute("aria-label")),
		).toEqual(
			files.slice(0, CHAT_FILE_LIMIT).map((file) => `Remove ${file.title}`),
		);
	});
});

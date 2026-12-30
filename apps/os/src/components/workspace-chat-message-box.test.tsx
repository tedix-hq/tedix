import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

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
const uploadWorkspaceChatFile = vi.hoisted(() =>
	vi.fn(async (_workspace: string, file: File) => ({
		resourceId: "pasted",
		filename: file.name,
		mimeType: file.type,
	})),
);
vi.mock("@/lib/workspace-file-upload", async (original) => ({
	...(await original<typeof import("@/lib/workspace-file-upload")>()),
	uploadWorkspaceChatFile,
}));

import { DEFAULT_OS_USER_PREFERENCES } from "@tedix/api-contract/schemas/user-settings";
import { userPreferencesQueryOptions } from "@/lib/query-options/admin";
import { composerFormattingSetting } from "@/lib/browser-setting";
import { applyWorkspaceChatEvents } from "@/lib/workspace-chat-turn-events";
import { WorkspaceChat } from "./workspace-chat";
import { fakeWorkspaceChatClient } from "./workspace-chat-test-client";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// happy-dom reports a selection change while CodeMirror is still making it;
// browsers report it afterwards.
document.addEventListener("selectionchange", (event) =>
	event.stopImmediatePropagation(),
);

// The page is quiet at once, so the formatted editor starts with it.
vi.stubGlobal("requestIdleCallback", (run: () => void) => {
	run();
	return 0;
});
vi.stubGlobal("cancelIdleCallback", () => {});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	sessionStorage.clear();
	localStorage.clear();
	uploadWorkspaceChatFile.mockClear();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

const loadEditor = () =>
	act(async () => void (await import("./composer-editor")));
async function mount(
	fake: ReturnType<typeof fakeWorkspaceChatClient>,
	formatted: boolean,
	loaded = formatted,
) {
	composerFormattingSetting.set(formatted ? "on" : "off");
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, staleTime: Infinity } },
	});
	queryClient.setQueryData<unknown>(userPreferencesQueryOptions().queryKey, {
		preferences: DEFAULT_OS_USER_PREFERENCES,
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
	if (!loaded) return;
	await loadEditor();
	expect(EditorView.findFromDOM(host)).not.toBeNull();
}

const box = () =>
	host.querySelector<HTMLTextAreaElement>("[data-workspace-chat-input]")!;
const placeholder = () =>
	box().getAttribute("aria-placeholder") ?? box().placeholder;
function type(text: string) {
	act(() => {
		const editor = EditorView.findFromDOM(host);
		if (editor) {
			editor.dispatch({
				changes: { from: 0, to: editor.state.doc.length, insert: text },
			});
			return;
		}
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(box(), text);
		box().dispatchEvent(new Event("input", { bubbles: true }));
	});
}
function press(key: string, init: KeyboardEventInit = {}) {
	act(() => {
		box().dispatchEvent(
			new KeyboardEvent("keydown", {
				key,
				bubbles: true,
				cancelable: true,
				...init,
			}),
		);
	});
}
async function paste(text: string) {
	const event = new Event("paste", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", {
		value: { files: [], getData: () => text },
	});
	await act(async () => {
		box().dispatchEvent(event);
	});
}

// Stays first: the page keeps the editor once any test has loaded it.
it("keeps what is being typed in the plain box until the draft is put away", async () => {
	await mount(fakeWorkspaceChatClient("c1"), true, false);
	type("Ask this later");
	await loadEditor();
	expect(EditorView.findFromDOM(host)).toBeNull();
	press("s", { metaKey: true });
	expect(EditorView.findFromDOM(host)).not.toBeNull();
	expect(box().value).toBe("");
});

describe.each([
	{ name: "plain", formatted: false },
	{ name: "formatted", formatted: true },
])("the workspace chat's $name message box", ({ name, formatted }) => {
	it("stashes the draft and brings it back to an empty box after a reload", async () => {
		const fake = fakeWorkspaceChatClient("c1");
		await mount(fake, formatted);
		type("Ask this later");
		press("s", { metaKey: true });
		expect(box().value).toBe("");
		act(() => root.unmount());
		root = createRoot(host);
		await mount(fakeWorkspaceChatClient("c1"), formatted);
		press("s", { ctrlKey: true });
		expect(box().value).toBe("Ask this later");
		type("");
		press("s", { ctrlKey: true });
		expect(box().value).toBe("");
	});

	it("attaches a paste of 32 KiB as a file, unless pasted inline", async () => {
		await mount(fakeWorkspaceChatClient("c1"), formatted);
		const large = "a".repeat(32 * 1024);
		await paste(large.slice(1));
		press("v", { metaKey: true, shiftKey: true });
		await paste(large);
		expect(uploadWorkspaceChatFile).not.toHaveBeenCalled();
		await paste(large);
		expect(uploadWorkspaceChatFile.mock.calls[0]![1].name).toBe(
			"pasted-text.txt",
		);
	});

	it("sends the quotes that were kept ahead of the message, without a removed one", async () => {
		sessionStorage.setItem(
			"tedix.workspace-chat.quotes.ws-1:c1",
			JSON.stringify([
				{ id: "1", text: "First line\n\nSecond @Ada", comment: "Why?" },
				{ id: "2", text: "Not this one", comment: "" },
			]),
		);
		const fake = fakeWorkspaceChatClient("c1");
		await mount(fake, formatted);
		act(() =>
			host
				.querySelector<HTMLButtonElement>(
					'[aria-label="Remove quote: Not this one"]',
				)!
				.click(),
		);
		type("And what next?");
		press("Enter");
		expect(fake.calls).toContainEqual([
			"sendTurn",
			expect.objectContaining({
				text: "> First line\n>\n> Second @Ada\n\nWhy?\n\nAnd what next?",
			}),
		]);
		expect(host.querySelector('[aria-label^="Remove quote"]')).toBeNull();
		expect(
			sessionStorage.getItem("tedix.workspace-chat.quotes.ws-1:c1"),
		).toBeNull();
	});

	it("offers the suggested next message until Tab takes it or Escape drops it", async () => {
		const fake = fakeWorkspaceChatClient("c1");
		await mount(fake, formatted);
		const suggest = (turnId: string, seq: number) =>
			act(() => {
				const at = "2026-12-28T12:00:00.000Z";
				const base = { at, conversationId: "c1", turnId };
				fake.set({
					state: {
						...applyWorkspaceChatEvents(fake.client.getSnapshot().state, [
							{
								...base,
								seq,
								type: "turn.started",
								text: "Hi",
								authorId: "p",
								authorKind: "person",
							},
							{
								...base,
								seq: seq + 1,
								type: "turn.finished",
								status: "done",
								durationMs: 1,
							},
						]),
						nextMessage: {
							conversationId: "c1",
							turnId,
							text: "Show the details",
						},
					},
				});
			});
		suggest(`${name}-1`, 1);
		expect(placeholder()).toBe("Show the details");
		press("Escape");
		expect(placeholder()).not.toBe("Show the details");
		suggest(`${name}-2`, 3);
		press("Tab");
		expect(box().value).toBe("Show the details");
		expect(fake.calls.filter(([name]) => name === "sendTurn")).toEqual([]);
	});

	it.each(["an app up to 0.1.147", "a newer app"])(
		"sends the message handed over by the quick chat bar of %s and keeps the draft",
		async (app) => {
			const agent = vi
				.spyOn(navigator, "userAgent", "get")
				.mockReturnValue("Mozilla/5.0 TedixDesktop/0.1.146");
			const fake = fakeWorkspaceChatClient("c1");
			await mount(fake, true);
			type("Not sent yet");
			if (app === "a newer app") {
				const detail: { text: string; draftOnly: boolean; outcome?: unknown } =
					{ text: "Plan my week", draftOnly: false };
				act(() => {
					window.dispatchEvent(
						new CustomEvent("tedix:new-chat", { detail, cancelable: true }),
					);
				});
				for (let wait = 0; wait < 3; wait++)
					await act(() => new Promise((done) => setTimeout(done, 210)));
				expect(await detail.outcome).toBe("sent");
			} else {
				// The lookup these installed apps run in the page.
				const field = document.querySelector<HTMLTextAreaElement>(
					'textarea[aria-label^="Message"]',
				)!;
				act(() => {
					Object.getOwnPropertyDescriptor(
						HTMLTextAreaElement.prototype,
						"value",
					)!.set!.call(field, "Plan my week");
					field.dispatchEvent(new Event("input", { bubbles: true }));
				});
				act(() =>
					field
						.closest("form")!
						.querySelector<HTMLButtonElement>('button[type="submit"]')!
						.click(),
				);
			}
			expect(fake.calls).toContainEqual([
				"sendTurn",
				expect.objectContaining({ text: "Plan my week" }),
			]);
			expect(
				host.querySelector('[aria-label="Stashed drafts: 1"]'),
			).not.toBeNull();
			agent.mockRestore();
		},
	);
});

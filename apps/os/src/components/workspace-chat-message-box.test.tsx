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
import { applyWorkspaceChatEvents } from "@/lib/workspace-chat-turn-events";
import { WorkspaceChat } from "./workspace-chat";
import { fakeWorkspaceChatClient } from "./workspace-chat-test-client";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	sessionStorage.clear();
	localStorage.clear();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

function mount(fake: ReturnType<typeof fakeWorkspaceChatClient>) {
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
function press(key: string, init: KeyboardEventInit = {}) {
	act(() => {
		textarea().dispatchEvent(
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
		textarea().dispatchEvent(event);
	});
	return event.defaultPrevented;
}

describe("the workspace chat's message box", () => {
	it("stashes the draft and brings it back to an empty box after a reload", () => {
		const fake = fakeWorkspaceChatClient("c1");
		mount(fake);
		type("Ask this later");
		press("s", { metaKey: true });
		expect(textarea().value).toBe("");
		act(() => root.unmount());
		root = createRoot(host);
		mount(fakeWorkspaceChatClient("c1"));
		press("s", { ctrlKey: true });
		expect(textarea().value).toBe("Ask this later");
		type("");
		press("s", { ctrlKey: true });
		expect(textarea().value).toBe("");
	});

	it("attaches a paste of 32 KiB as a file, unless pasted inline", async () => {
		mount(fakeWorkspaceChatClient("c1"));
		const large = "a".repeat(32 * 1024);
		expect(await paste(large.slice(1))).toBe(false);
		press("v", { metaKey: true, shiftKey: true });
		expect(await paste(large)).toBe(false);
		expect(uploadWorkspaceChatFile).not.toHaveBeenCalled();
		expect(await paste(large)).toBe(true);
		expect(uploadWorkspaceChatFile.mock.calls[0]![1].name).toBe(
			"pasted-text.txt",
		);
	});

	it("offers the suggested next message until Tab takes it or Escape drops it", () => {
		const fake = fakeWorkspaceChatClient("c1");
		mount(fake);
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
		suggest("t1", 1);
		expect(textarea().placeholder).toBe("Show the details");
		press("Escape");
		expect(textarea().placeholder).not.toBe("Show the details");
		suggest("t2", 3);
		press("Tab");
		expect(textarea().value).toBe("Show the details");
		expect(fake.calls.filter(([name]) => name === "sendTurn")).toEqual([]);
	});
});

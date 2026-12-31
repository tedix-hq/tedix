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
import {
	hostWorkspaceChatDrafts,
	offerWorkspaceChatDraft,
} from "@/lib/workspace-chat-draft-handoff";
import { presentationFromDocumentAction } from "./output-file-actions";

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
import { fakeWorkspaceChatClient } from "./workspace-chat-test-client";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ERRORS = [
	'The app "Visit counter" reported 1 error while it was running. Please find the cause and fix it.',
	"```",
	"1. Error (client.js line 4): TypeError: rows is undefined",
	"```",
].join("\n");

let host: HTMLDivElement;
let root: Root;
let stopHost: () => void;

beforeEach(() => {
	window.sessionStorage.clear();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	stopHost = hostWorkspaceChatDrafts("ws-1", () => {});
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	stopHost();
});

function mount(fake: ReturnType<typeof fakeWorkspaceChatClient>) {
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
const sends = (fake: ReturnType<typeof fakeWorkspaceChatClient>) =>
	fake.calls.filter(([name]) => name === "sendTurn");

describe("text handed to the workspace chat's message box", () => {
	it("goes after what the person was already typing", () => {
		const fake = fakeWorkspaceChatClient("c1");
		mount(fake);
		type("While you are at it, rename the button.");
		act(() => {
			offerWorkspaceChatDraft("ws-1", ERRORS);
		});
		expect(textarea().value).toBe(
			`While you are at it, rename the button.\n\n${ERRORS}`,
		);
		expect(sends(fake)).toEqual([]);
	});

	it("offers the selected document by ID for review without sending the draft", () => {
		const fake = fakeWorkspaceChatClient("c1");
		mount(fake);
		const action = presentationFromDocumentAction({
			workspaceId: "ws-1",
			outputId: "brief-2",
			title: "Launch brief",
		});
		act(() => action!.onSelect());
		expect(textarea().value).toContain('"Launch brief" (file ID: brief-2)');
		expect(textarea().value).toContain("Prepare it for my review");
		expect(sends(fake)).toEqual([]);
	});
});

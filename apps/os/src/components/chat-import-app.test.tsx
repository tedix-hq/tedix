import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ChatImportApp } from "./chat-import-app";

const { save, navigate } = vi.hoisted(() => ({
	save: vi.fn(async () => ({
		workspaceId: "private",
		conversationId: "continued",
	})),
	navigate: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { conversations: { confirmImport: save } } },
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		osWorkspaces: { workspaces: { personal: { key: () => ["private"] } } },
	},
}));

it("previews a local session before sending only confirmed dialogue to private Chats", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ChatImportApp />
				</QueryClientProvider>,
			),
		);
		await act(async () => host.querySelector("button")!.click());
		const input =
			document.querySelector<HTMLInputElement>('input[type="file"]')!;
		const file = new File(
			[
				JSON.stringify({
					type: "event_msg",
					payload: {
						type: "user_message",
						message: "Where?",
						metadata: "private detail",
					},
				}),
			],
			"rollout.jsonl",
		);
		Object.defineProperty(input, "files", { value: [file] });
		await act(async () => {
			input.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(document.body.textContent).toContain("Where?");
		expect(save).not.toHaveBeenCalled();
		const confirm = Array.from(document.querySelectorAll("button")).find(
			(b) => b.textContent === "Import and open chat",
		)!;
		await act(async () => confirm.click());
		expect(save).toHaveBeenCalledExactlyOnceWith({
			importId: expect.any(String),
			transcript: {
				provider: "codex",
				title: "Codex: Where?",
				messages: [{ role: "user", text: "Where?" }],
			},
		});
		expect(navigate).toHaveBeenCalledWith(
			expect.objectContaining({ to: "/chat" }),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

import { describe, expect, it, vi } from "vite-plus/test";
import {
	askedTurnStatus,
	askWorkspaceChat,
	hostWorkspaceChatDrafts,
	noteAskedTurn,
	receiveWorkspaceChatAsks,
} from "./workspace-chat-draft-handoff";

describe("handing text to the workspace chat", () => {
	it("sends an app's ask once the chat is on screen and reports its turn to that app only", async () => {
		const reveal = vi.fn();
		const stopHost = hostWorkspaceChatDrafts("ws-d", reveal);
		const asked = askWorkspaceChat("ws-d", {
			text: "Summarise these rows",
			conversation: "new",
			fromAppId: "app-1",
		});
		expect(reveal).toHaveBeenCalledOnce();
		const take = vi.fn(() => "turn-1");
		const stop = receiveWorkspaceChatAsks("ws-d", take);
		expect(await asked).toBe("turn-1");
		expect(take).toHaveBeenCalledExactlyOnceWith({
			text: "Summarise these rows",
			conversation: "new",
			fromAppId: "app-1",
		});
		noteAskedTurn("turn-1", { status: "done", text: "Three rows." });
		expect(askedTurnStatus("app-1", "turn-1")).toEqual({
			status: "done",
			text: "Three rows.",
		});
		expect(askedTurnStatus("app-2", "turn-1")).toBeNull();
		stop();
		stopHost();
	});
});

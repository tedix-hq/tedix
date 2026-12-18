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

	it("drops unsent asks when the last host leaves, even if the chat reopens", async () => {
		const workspaceId = "ws-reopened";
		const stopFirstHost = hostWorkspaceChatDrafts(workspaceId, vi.fn());
		const stopLastHost = hostWorkspaceChatDrafts(workspaceId, vi.fn());
		const asked = askWorkspaceChat(workspaceId, {
			text: "Summarise these rows",
			conversation: "current",
			fromAppId: "app-1",
		});

		stopFirstHost();
		expect(await Promise.race([asked, Promise.resolve("pending")])).toBe(
			"pending",
		);
		stopLastHost();
		expect(await Promise.race([asked, Promise.resolve("pending")])).toBeNull();

		const stopNewHost = hostWorkspaceChatDrafts(workspaceId, vi.fn());
		const take = vi.fn(() => "new-turn");
		const stopTaking = receiveWorkspaceChatAsks(workspaceId, take);
		expect(take).not.toHaveBeenCalled();
		stopTaking();
		stopNewHost();
	});

	it("retains only the 200 most recent asked turns", async () => {
		const workspaceId = "ws-ask-history";
		const stopHost = hostWorkspaceChatDrafts(workspaceId, vi.fn());
		let turnNumber = 0;
		const stopTaking = receiveWorkspaceChatAsks(
			workspaceId,
			() => `history-${++turnNumber}`,
		);

		for (let index = 0; index < 201; index++) {
			await askWorkspaceChat(workspaceId, {
				text: "Summarise these rows",
				conversation: "current",
				fromAppId: "app-history",
			});
		}

		expect(askedTurnStatus("app-history", "history-1")).toBeNull();
		expect(askedTurnStatus("app-history", "history-2")?.status).toBe("running");
		expect(askedTurnStatus("app-history", "history-201")?.status).toBe(
			"running",
		);
		stopTaking();
		stopHost();
	});
});

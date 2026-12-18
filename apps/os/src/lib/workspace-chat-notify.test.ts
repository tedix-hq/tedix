import { afterEach, expect, it, vi } from "vite-plus/test";
import { notifyChatPosted } from "./workspace-chat-notify";

const notifyChat = vi.hoisted(() => vi.fn());

vi.mock("./api", () => ({ osApi: { workspaceUnread: { notifyChat } } }));
vi.mock("./workspace-toasts", () => ({ noteChatAsked: vi.fn() }));

afterEach(() => vi.useRealTimers());

it("retries a rejected chat notification once, even if the retry also rejects", async () => {
	vi.useFakeTimers();
	notifyChat.mockRejectedValue(new Error("Request failed"));
	const input = {
		workspaceId: "workspace",
		conversationId: "conversation",
		mentionedUserIds: ["mentioned-user"],
	};

	notifyChatPosted(input);
	await vi.advanceTimersByTimeAsync(1_500);
	await vi.dynamicImportSettled();
	expect(notifyChat).toHaveBeenCalledTimes(1);

	await vi.advanceTimersByTimeAsync(4_999);
	expect(notifyChat).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(1);
	await vi.dynamicImportSettled();
	expect(notifyChat).toHaveBeenCalledTimes(2);
	expect(notifyChat).toHaveBeenLastCalledWith(input);

	await vi.advanceTimersByTimeAsync(5_000);
	expect(notifyChat).toHaveBeenCalledTimes(2);
});

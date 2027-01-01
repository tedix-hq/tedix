import { beforeEach, expect, it, vi } from "vite-plus/test";

const readMessages = vi.fn();
const previewChatImport = vi.fn();
const saveChosenConversation = vi.fn();
vi.mock("./api", () => ({ osApi: { kernelRuntime: { readMessages } } }));
vi.mock("./chat-import-save", () => ({
	previewChatImport,
	saveChosenConversation,
	saveChatImport: vi.fn(),
}));

const { moveHomeChat } = await import("./home-chat-move");

const message = (id: string, role: string, content: string, extra = {}) => ({
	id,
	organizationId: "org",
	conversationId: "home:1",
	role,
	status: "completed",
	content,
	createdAt: `2026-01-01T00:00:0${id}.000Z`,
	...extra,
});

beforeEach(() => {
	vi.clearAllMocks();
	previewChatImport.mockResolvedValue({ kind: "new" });
	saveChosenConversation.mockResolvedValue({
		address: { workspaceId: "w", conversationId: "c" },
	});
});

it("copies every page of an older chat in order and leaves out unfinished replies", async () => {
	// The newest page comes first; its cursor leads to the older one.
	readMessages
		.mockResolvedValueOnce({
			messages: [
				message("3", "user", "Second question"),
				message("4", "assistant", "half", { status: "streaming" }),
				message("5", "tool", "{}"),
			],
			nextCursor: "older",
		})
		.mockResolvedValueOnce({
			messages: [
				message("1", "user", "First question", {
					attachments: [
						{
							content: "x",
							fileName: "plan.pdf",
							mimeType: "a/b",
							type: "file",
						},
					],
				}),
				message("2", "assistant", "First answer"),
			],
			nextCursor: null,
		});

	await expect(
		moveHomeChat({
			id: "home:1",
			organizationId: "org",
			title: "Plans",
			status: "active",
			createdAt: "2026-01-01T00:00:00.000Z",
		}),
	).resolves.toEqual({ workspaceId: "w", conversationId: "c" });

	expect(readMessages).toHaveBeenNthCalledWith(2, {
		conversationId: "home:1",
		limit: 200,
		cursor: "older",
	});
	const [sections, oneChat] = previewChatImport.mock.calls[0]!;
	expect(oneChat).toBe(true);
	expect(sections).toHaveLength(1);
	expect(sections[0]).toMatchObject({
		provider: "tedix-home",
		title: "Plans",
		thread: { threadId: "home:1" },
	});
	expect(
		sections[0].messages.map(({ text }: { text: string }) => text),
	).toEqual([
		"First question\n\n[File: plan.pdf]",
		"First answer",
		"Second question",
	]);
});

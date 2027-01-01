import { beforeEach, expect, it, vi } from "vite-plus/test";

const readMessages = vi.fn();
const readAttachment = vi.fn();
const upload = vi.fn();
const saveChatImport = vi.fn();
const previewChatImport = vi.fn();
vi.mock("./api", () => ({
	osApi: { kernelRuntime: { readMessages, readAttachment } },
}));
vi.mock("./workspace-file-upload", () => ({ uploadWorkspaceChatFile: upload }));
vi.mock("./chat-import-save", () => ({
	previewChatImport,
	saveChatImport,
	chatImportPages: () => [{}],
	missingImportFiles: () => [
		{ key: "plan", messageKey: "1", file: { id: "0", name: "plan.txt" } },
	],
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
	previewChatImport.mockResolvedValue({ kind: "new", workspaceId: "w" });
	saveChatImport.mockResolvedValue({ workspaceId: "w", conversationId: "c" });
	readAttachment.mockResolvedValue({
		attachment: {
			content: "data:text/plain;base64,aGk=",
			mimeType: "text/plain",
		},
	});
	upload.mockResolvedValue({ resourceId: "r" });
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
							content: "tedix-attachment:abc",
							fileName: "plan.txt",
							mimeType: "text/plain",
							type: "file",
						},
					],
				}),
				message("2", "assistant", "First answer", {
					metadata: { metadata: { approvalRequestId: "a1" } },
				}),
				message("6", "user", "[System: the run ended]", {
					metadata: { author: { type: "service" } },
				}),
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
	const [first, answer, second, notice] = sections[0].messages;
	expect(first).toMatchObject({
		text: "First question",
		at: "2026-01-01T00:00:01.000Z",
		files: [{ id: "0", name: "plan.txt" }],
	});
	expect(first.sender).toBeUndefined();
	expect(answer.text).toContain("/work?tab=needs-you&type=approvals");
	expect(second.text).toBe("Second question");
	expect(notice.sender).toBe("system");

	// The file's contents travel with the copy.
	const [, chosen, uploads] = saveChatImport.mock.calls[0]!;
	expect(await chosen.get("plan").text()).toBe("hi");
	expect(uploads.get(chosen.get("plan"))).toBe("r");
});

import { beforeEach, expect, test, vi } from "vite-plus/test";

const preferences = vi.hoisted(() => vi.fn());
vi.mock("./member-agent-defaults", () => ({ memberPreferences: preferences }));
vi.mock("./workspace-side-chat", () => ({
	messageText: ({ content }: { content: string }) => content,
}));
vi.mock("./session-access", () => ({ workspaceSessionAccess: vi.fn() }));

import { createNextMessageSuggester } from "./workspace-next-message";

const titleModelFor = vi.fn(async () => null);
const suggest = createNextMessageSuggester({
	env: {} as never,
	ctx: {} as never,
	store: {
		exec: () => [{ turn_id: "t1" }] as never,
		get: vi.fn(),
		put: vi.fn(),
	},
	titleModelFor,
});
const run = () =>
	suggest(
		{ organizationId: "o", workspaceId: "w" },
		{ conversationId: "c", turnId: "t1" } as never,
		"user",
	);

beforeEach(() => titleModelFor.mockClear());

test("a person who turned suggestions off causes no model call", async () => {
	preferences.mockResolvedValue({ value: { suggestNextMessage: false } });
	await run();
	expect(titleModelFor).not.toHaveBeenCalled();
	preferences.mockResolvedValue({ value: {} });
	await run();
	expect(titleModelFor).toHaveBeenCalledOnce();
});

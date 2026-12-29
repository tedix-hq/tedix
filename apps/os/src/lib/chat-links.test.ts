import { expect, it } from "vite-plus/test";
import { pastedChatLink, promptFromLink, promptLink } from "./chat-links";

const origin = "https://acme.os.example";
const workspaceId = "00000030-0000-4000-8000-000000000001";

it("takes only a link to a workspace chat of this organization", () => {
	const chat = { workspaceId, conversationId: "c-1" };
	expect(
		pastedChatLink(
			` ${origin}/chat?conversation=ws%3A${workspaceId}%3Ac-1 `,
			origin,
		),
	).toEqual(chat);
	expect(
		pastedChatLink(
			`${origin}/workspace/${workspaceId}?conversation=c-1`,
			origin,
		),
	).toEqual(chat);
	for (const text of [
		`https://acme.os.example.evil.test/chat?conversation=ws:${workspaceId}:c-1`,
		`see ${origin}/chat?conversation=ws:${workspaceId}:c-1`,
		`${origin}/chat?conversation=home:os:1`,
		`${origin}/work?conversation=ws:${workspaceId}:c-1`,
	])
		expect(pastedChatLink(text, origin)).toBeNull();
});

it("fills in a prompt link's message without what a reader cannot see", () => {
	const link = new URL(promptLink("Plan & check #1\nthen ship", origin));
	expect(promptFromLink(link.searchParams.get("prompt"))).toBe(
		"Plan & check #1\nthen ship",
	);
	expect(promptFromLink("Hi\u200b the\u{e0041}re")).toBe("Hi there");
	expect(promptFromLink("x".repeat(8_001))).toBeUndefined();
});

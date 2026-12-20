import { expect, it } from "vite-plus/test";
import { readLocalChat } from "@tedix/api-contract/utils/local-chat-import";

function lines(...rows: unknown[]) {
	return rows.map((row) => JSON.stringify(row)).join("\r\n");
}

it("keeps Claude Code dialogue without tool results, sidechains or thinking", () => {
	const user = { type: "user", message: { role: "user", content: "Where?" } };
	const result = readLocalChat(
		lines(
			{ ...user, isMeta: true },
			user,
			{ ...user, isSidechain: true },
			{
				type: "user",
				message: {
					role: "user",
					content: [{ type: "tool_result", content: "private" }],
				},
			},
			{
				type: "assistant",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "private" },
						{ type: "text", text: "Paris." },
						{ type: "tool_use", input: "private" },
					],
				},
			},
		),
	);
	expect(result.transcript.messages).toEqual([
		{ role: "user", text: "Where?" },
		{ role: "assistant", text: "Paris." },
	]);
});

it("imports Codex events once, excluding injected inputs and incomplete earlier turns", () => {
	const event = (type: string, message: string) => ({
		type: "event_msg",
		payload: { type, message },
	});
	const result = readLocalChat(
		lines(
			event("user_message", "x".repeat(60000)),
			event("agent_message", "old"),
			{
				type: "response_item",
				payload: {
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "private" }],
				},
			},
			event("user_message", "Where?"),
			event("agent_reasoning", "private"),
			event("agent_message", "Paris."),
		),
	);
	expect(result.omitted).toBe(true);
	expect(result.transcript.messages).toEqual([
		{ role: "user", text: "Where?" },
		{ role: "assistant", text: "Paris." },
	]);
});

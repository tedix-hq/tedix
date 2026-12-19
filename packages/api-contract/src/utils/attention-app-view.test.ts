import { describe, expect, it } from "vite-plus/test";
import type { DeckCard } from "../schemas/attention";
import { attentionSource } from "./attention-card-display";
import { deckDisplayCard } from "./attention-deck-card";
import { attentionMarkdown } from "./attention-markdown";
const id = "11111111-1111-4111-8111-111111111111";
function raw(
	kind = "question",
	metadata: Record<string, unknown> = {},
): DeckCard {
	return {
		id,
		kind,
		label: "Original question",
		project: "Sample project",
		urgency: "later",
		decision: null,
		source: `/work?tab=needs-you&type=decisions#card=${id}`,
		requestedAt: "2026-10-19T12:00:00Z",
		dueAt: null,
		score: 0,
		presentation: copy,
		interaction: {
			request: {
				id,
				kind,
				subject: "Original question",
				prompt: "Source prompt",
				metadata,
				version: 4,
				creatorType: "system",
			},
			canRespond: true,
			askedBy: "Sample assistant",
		},
	} as DeckCard;
}
const copy = {
	version: 2,
	context: "Your customer is waiting for a reply.",
	title: "Keep the prepared answer?",
	body: "Saves the answer for review.",
	recommendation: "The customer asked for these details.",
	stakes: "Due tomorrow",
};
describe("headless attention view adaptation", () => {
	it("renders bounded Markdown and rejects unsafe source links", () => {
		const view = deckDisplayCard(raw(), 0, {
			osOrigin: "https://orchard.os.example.test",
		});
		expect(attentionMarkdown([view], false)).toContain(
			"Some sources could not be read",
		);
		expect(attentionMarkdown([view], true)).toContain(
			"https://orchard.os.example.test/work?tab=needs-you&type=decisions#card=",
		);
		expect(attentionMarkdown([view], true).split("\n")[0]).not.toContain(id);
		expect(attentionMarkdown([view], true)).toContain(
			"Details: [Original request]",
		);
		expect(attentionMarkdown([], false)).not.toContain("Nothing needs");
		for (const source of [
			"javascript:alert(1)",
			"//example.test",
			"http://example.test",
		])
			expect(attentionSource(source)).toBe("/work");
		expect(
			attentionSource(
				"/work?tab=needs-you&type=decisions",
				"https://orchard.os.example.test",
			),
		).toBe("https://orchard.os.example.test/work?tab=needs-you&type=decisions");
		for (const source of [
			"/\\example.test",
			"/\n/example.test",
			"https://user:password@example.test",
		])
			expect(attentionSource(source, "https://orchard.os.example.test")).toBe(
				"https://orchard.os.example.test/work",
			);
	});
});

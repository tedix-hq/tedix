import { describe, expect, it } from "vite-plus/test";
import { attentionSource } from "./attention-card-display";
import { deckDisplayCard } from "./attention-deck-card";
import { attentionMarkdown } from "./attention-markdown";
const osOrigin = "https://orchard.os.example.test";

describe("headless attention view adaptation", () => {
	it("links to the original card without putting its ID in the heading", () => {
		const id = "11111111-1111-4111-8111-111111111111";
		const source = `/work?tab=needs-you&type=decisions#card=${id}`;
		const view = deckDisplayCard(
			{
				id,
				kind: "question",
				label: "Original question",
				project: "Sample project",
				urgency: "later",
				decision: null,
				source,
				requestedAt: "2026-10-19T12:00:00Z",
				dueAt: null,
				score: 0,
			},
			0,
			{ osOrigin },
		);
		const markdown = attentionMarkdown([view], true);
		expect(markdown).toContain(`](${osOrigin}${source})`);
		expect(markdown.split("\n")[0]).not.toContain(id);
		expect(attentionMarkdown([view], false)).toMatch(
			/incomplete|could not be read/i,
		);
	});

	it("does not give an all-clear when no cards loaded from an incomplete inventory", () => {
		expect(attentionMarkdown([], false)).not.toContain(
			attentionMarkdown([], true),
		);
	});

	it("falls back to Work for unsafe source links", () => {
		for (const source of [
			"javascript:alert(1)",
			"//example.test",
			"http://example.test",
		])
			expect(attentionSource(source)).toBe("/work");
		for (const source of [
			"/\\example.test",
			"/\n/example.test",
			"https://user:password@example.test",
		])
			expect(attentionSource(source, osOrigin)).toBe(`${osOrigin}/work`);
	});
});

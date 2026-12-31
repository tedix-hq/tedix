import { describe, expect, it } from "vite-plus/test";
import { summarizeSkillEntry } from "./cognitive-skill-catalog";

describe("summarizeSkillEntry", () => {
	it("keeps the frontmatter tools list that the preview cut drops", () => {
		const entry = summarizeSkillEntry({
			content: [
				"---",
				"name: triage-inbox",
				`description: ${"Sort new inbox requests by owner and urgency. ".repeat(6)}`,
				"tools: [google_gmail.search_messages, work, 'bad ref!', work]",
				"---",
				"# Triage inbox",
			].join("\n"),
			files: null,
		});
		expect(entry.content).toContain("[summary view — truncated");
		expect(entry.content).not.toContain("tools:");
		expect(entry.tools).toEqual(["google_gmail.search_messages", "work"]);
	});

	it.each([
		["readOnly: true", true],
		["readOnly: false", undefined],
		['readOnly: "true"', undefined],
		["destructive: false", undefined],
	])(
		"projects only an explicit read-only declaration (%s)",
		(annotation, expected) => {
			const entry = summarizeSkillEntry({
				content: [
					"---",
					`description: ${"Read and summarize new requests. ".repeat(10)}`,
					"capabilities:",
					"  expectedAnnotations:",
					`    ${annotation}`,
					"---",
				].join("\n"),
			});
			expect(entry.content).not.toContain("expectedAnnotations");
			expect(entry.declaresReadOnly).toBe(expected);
		},
	);
});

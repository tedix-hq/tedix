import { expect, test } from "bun:test";
import { joinTrailerParagraphs } from "./commit-trailers";

test("joins split trailers without hiding duplicate work items or malformed sessions", () => {
	const heading = "fix: update the board\n\nExplain the change.\n\n";
	const trailers = [
		"Work-Item: 11111111-1111-4111-8111-111111111111",
		"Work-Item: 22222222-2222-4222-8222-222222222222",
		"Agent-Session: opencode:invented-session",
	];

	expect(joinTrailerParagraphs(`${heading}${trailers.join("\n\n")}\n`)).toBe(
		`${heading}${trailers.join("\n")}\n`,
	);
});

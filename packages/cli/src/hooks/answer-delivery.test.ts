import { expect, test } from "bun:test";
import {
	ANSWERS_LIMIT,
	answersMessage,
	type PendingAnswer,
} from "./answer-delivery";

test.each([
	{ limit: ANSWERS_LIMIT, body: "a".repeat(1000) },
	{ limit: 3000, body: "\u0000".repeat(1000) },
])("bounds a batch at $limit characters plus the header", ({ limit, body }) => {
	const answers: PendingAnswer[] = Array.from({ length: 50 }, (_, index) => ({
		requestId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
		responseId: `response-${index}`,
		subject: `Question ${index}?`,
		body,
		respondedAt: "2026-01-01T00:00:00Z",
		sessionId: "session",
		host: null,
		workItemId: null,
		projectId: null,
	}));

	const [, ...lines] = answersMessage(answers, limit).split("\n");
	expect(lines.join("\n").length).toBeLessThanOrEqual(limit);
	const overflow = lines.pop();
	expect(lines.length).toBeGreaterThan(0);
	expect(lines.length).toBeLessThanOrEqual(Math.floor(limit / 400));
	expect(overflow).toContain(
		`and ${answers.length - lines.length} more: read them with tedix work interaction-get <id>`,
	);
	expect(overflow?.split("IDs, oldest first: ")[1]?.split(", ")).toEqual(
		answers.slice(lines.length).map((answer) => answer.requestId),
	);
	for (const [index, line] of lines.entries()) {
		expect(line).toStartWith(`${index + 1}. To "Question ${index}?": `);
		expect(line).toContain(
			`tedix work interaction-get ${answers[index]!.requestId}`,
		);
	}
});

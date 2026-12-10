import { describe, expect, it } from "vite-plus/test";
import {
	agentRunOutcomeLesson,
	OUTCOME_LESSON_LIMIT,
} from "./agent-run-outcome-lesson";

const ORG = "00000000-0000-4000-8000-000000000501";
const TEDI = "starting-tedi";
const RUN = "00000000-0000-4000-8000-000000000502";
const ATTEMPT = "00000000-0000-4000-8000-000000000503";
const SHA = "a".repeat(40);

const work = {
	id: RUN,
	orgId: ORG,
	title: "Fix the date filter",
	executorId: "codex",
	stewardType: "tedi" as const,
	stewardId: TEDI,
	metadata: { source: "tedi.start_agent_run" },
};
const attempt = {
	id: ATTEMPT,
	executorType: "external_agent" as const,
	outcome: "succeeded" as const,
	summary: "Result:\nFixed the off-by-one in the range and added a test.",
	attemptNumber: 1,
	startedAt: "2026-10-10T12:00:00.000Z",
	finishedAt: "2026-10-10T12:14:00.000Z",
	metadata: { laneResult: { commitSha: SHA } },
};

describe("agentRunOutcomeLesson", () => {
	it("stays bounded and keeps out code blocks and anything that looks like a secret", () => {
		const long = agentRunOutcomeLesson(
			{ ...work, title: "t".repeat(900) },
			{
				...attempt,
				summary: `Done. \`\`\`\n$ cat .env\nDATABASE_URL=postgres://example\n\`\`\` ${"word ".repeat(400)}`,
			},
		)!;
		expect(long.content.length).toBeLessThanOrEqual(OUTCOME_LESSON_LIMIT);
		expect(long.content).not.toContain("DATABASE_URL");
		expect(long.content).not.toContain("cat .env");
		const leaked = agentRunOutcomeLesson(work, {
			...attempt,
			summary: "Used api_key=abcdefghijklmnopqrstuvwxyz012345 to call it",
		})!;
		expect(leaked.content).not.toContain("abcdefghijklmnop");
		expect(leaked.content).toContain("Outcome: succeeded");
	});
});

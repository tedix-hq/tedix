import { expect, it } from "vite-plus/test";
import { workRunStatus } from "./work-item-run";

const NOW = new Date("2026-11-19T12:00:00.000Z");
const run = { live: false, steps: [] };
const attempt = (outcome: string) => ({
	id: "44444444-4444-4444-8444-444444444444",
	executorType: "agent",
	executorId: "a",
	outcome,
	finishedAt: "2026-11-19T11:00:00.000Z",
});

it("shows plain words for finished run outcomes", () => {
	const succeeded = workRunStatus(run, attempt("succeeded"), undefined, NOW);
	const failed = workRunStatus(run, attempt("failed"), undefined, NOW);
	const rejected = workRunStatus(run, attempt("rejected"), undefined, NOW);
	expect(succeeded).toMatch(/^Finished /);
	expect(failed).toMatch(/^Failed /);
	expect(rejected).toMatch(/^Rejected /);
	for (const text of [succeeded, failed, rejected])
		expect(text).not.toMatch(/succeeded|failed|rejected/);
});

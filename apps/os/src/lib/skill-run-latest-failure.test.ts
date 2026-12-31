import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { expect, it } from "vite-plus/test";
import { latestSkillFailure } from "./skill-run-latest-failure";

const run = (
	id: string,
	status: SkillRunSummary["status"],
	trigger: SkillRunSummary["trigger"] = "scheduled",
) => ({ id, status, trigger }) as SkillRunSummary;

it("reports a skill as failing only while its newest real result is a failure", () => {
	expect(
		latestSkillFailure([run("3", "completed"), run("2", "failed")], 50),
	).toBeNull();
	// A passing test or a skipped run does not repair a failing schedule.
	expect(
		latestSkillFailure(
			[
				run("6", "running"),
				run("5", "completed", "test"),
				run("4", "failed"),
				run("3", "skipped"),
				run("2", "failed"),
				run("1", "completed"),
			],
			50,
		),
	).toMatchObject({
		run: { id: "4" },
		streak: 2,
		streakMayBeLonger: false,
		retrying: true,
	});
	expect(
		latestSkillFailure([run("2", "failed"), run("1", "failed")], 2),
	).toMatchObject({ streak: 2, streakMayBeLonger: true, retrying: false });
});

import { expect, test } from "bun:test";
import {
	greenBase,
	hostedObservation,
	releaseEvidence,
	testedPostDeploySha,
	WATCH_TITLE,
} from "./hosted-suite.mjs";

test("a failed or cancelled ship cannot certify a release", () => {
	const payload = { sha: "a".repeat(40), surfaces: ["workspace-do"] };
	expect(releaseEvidence({ ...payload, conclusion: "failure" })).toBeNull();
	expect(releaseEvidence({ ...payload, status: "cancelled" })).toBeNull();
});

test("only a run with passing tests advances the baseline; skipped tests cannot clear an incident", async () => {
	const [passedSha, failedSha, skippedSha, liveSha] = ["a", "b", "c", "d"].map(
		(hex) => hex.repeat(40),
	);
	const repository = "example/product";
	const watch = {
		path: ".github/workflows/hosted-suite.yml",
		head_branch: "main",
		head_repository: { full_name: repository },
		head_sha: liveSha,
		display_title: WATCH_TITLE,
		status: "completed",
	};
	const run = (
		id: number,
		sha: string,
		conclusion: string,
		testResult: string,
	) => ({
		...watch,
		id,
		conclusion,
		jobs: [
			{ name: `Hosted suite @ ${sha}` },
			{ steps: [{ name: "Test suite", conclusion: testResult }] },
		],
	});
	const skipped = run(3, skippedSha, "success", "skipped");
	const failed = run(2, failedSha, "failure", "failure");
	const passed = run(1, passedSha, "success", "success");

	expect(
		await greenBase([skipped, failed, passed], liveSha, {
			isAncestor: () => true,
			testedOf: (candidate: typeof passed) =>
				testedPostDeploySha(candidate, candidate.jobs),
		}),
	).toBe(passedSha);
	expect(
		hostedObservation({
			projectId: "p",
			repository,
			run: skipped,
			jobs: skipped.jobs,
			message: "",
		}),
	).toBeNull();
});

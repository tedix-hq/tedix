import { describe, expect, test } from "bun:test";
import {
	greenBase,
	hostedObservation,
	releaseEvidence,
} from "./hosted-suite.mjs";

const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => x.repeat(40));
// Linear history a <- b <- c; d is off main.
const order = [a, b, c];
const isAncestor = (x: string, y: string) =>
	order.includes(x) && order.includes(y) && order.indexOf(x) < order.indexOf(y);

describe("release evidence", () => {
	// The deployment owner's post-deploy payload: Ship 46236608380 released
	// WorkspaceDO at c while api/os/builder health still reported b.
	const workerOnly = { sha: c, surfaces: ["workspace-do"] };
	test("an unrelated or failed ship certifies no release", () => {
		expect(
			releaseEvidence({ ...workerOnly, conclusion: "failure" }),
		).toBeNull();
		expect(releaseEvidence({ ...workerOnly, status: "cancelled" })).toBeNull();
	});
});

describe("post-deploy range", () => {
	const run = (id: number, sha: string, conclusion = "success") => ({
		id,
		status: "completed",
		conclusion,
		display_title: `Post-deploy tests @ ${sha}`,
	});
	test("starts after the last passing run, so a failed range is tested again", async () => {
		expect(
			await greenBase([run(3, b, "failure"), run(2, a)], c, { isAncestor }),
		).toBe(a);
	});
});

describe("hosted observation", () => {
	const base = {
		path: ".github/workflows/hosted-suite.yml",
		head_branch: "main",
		head_repository: { full_name: "example/product" },
		head_sha: d,
		html_url: "https://github.com/example/product/actions/runs/1",
	};
	test("a titled success with skipped tests cannot clear a failure", () => {
		expect(
			hostedObservation({
				projectId: "p",
				repository: "example/product",
				run: {
					...base,
					conclusion: "success",
					display_title: `Post-deploy tests @ ${b}`,
				},
				jobs: [
					{
						name: "Workspace apps/api",
						steps: [{ name: "Test suite", conclusion: "skipped" }],
					},
				],
			}),
		).toBeNull();
	});
});

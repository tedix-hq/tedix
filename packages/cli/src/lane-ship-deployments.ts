import * as z from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitSucceeds } from "./lane-git";
import { FullSha, type Deployment } from "./lane-deployment-schema";
import { ShipPlanLagSchema, ShipRunSchema } from "./ship-plan";

export const ghApiJson = async (path: string): Promise<unknown> =>
	JSON.parse(
		(
			await promisify(execFile)("gh", ["api", path], {
				encoding: "utf8",
				timeout: 30_000,
				maxBuffer: 16 * 1024 * 1024,
			})
		).stdout,
	);

const CompareSchema = z.object({
	status: z.enum(["ahead", "identical", "behind", "diverged"]),
});

async function assertOnTargetMain(
	api: (path: string) => Promise<unknown>,
	target: string,
	ancestor: string,
	descendant: string,
) {
	const { status } = CompareSchema.parse(
		await api(`repos/${target}/compare/${ancestor}...${descendant}`),
	);
	if (status !== "ahead" && status !== "identical")
		throw new Error(`${ancestor} is not on ${target} main`);
}

/**
 * Deploy proof for a repository whose changes ship through Ship workflow
 * runs instead of a deployed service's health revision: the commits must be
 * on its main and inside the head of its latest successful main Ship run.
 */
export async function shipDeployments(
	target: string,
	commits: string[],
	workflowId: number,
	api: (path: string) => Promise<unknown>,
): Promise<Deployment[]> {
	const main = z
		.object({ object: z.object({ sha: FullSha }) })
		.parse(await api(`repos/${target}/git/ref/heads/main`)).object.sha;
	for (const commit of commits)
		await assertOnTargetMain(api, target, commit, main);
	const { workflow_runs } = z
		.object({ workflow_runs: z.array(ShipRunSchema) })
		.parse(
			await api(
				`repos/${target}/actions/workflows/${workflowId}/runs?branch=main&status=success&per_page=1`,
			),
		);
	const run = workflow_runs[0];
	if (
		!run ||
		run.status !== "completed" ||
		run.conclusion !== "success" ||
		run.head_branch !== "main"
	)
		throw new Error(`${target} has no successful Ship run on main`);
	await assertOnTargetMain(api, target, run.head_sha, main);
	for (const commit of commits)
		await assertOnTargetMain(api, target, commit, run.head_sha);
	return [
		{
			url: `https://github.com/${target}/actions/runs/${run.id}`,
			sha: run.head_sha,
		},
	];
}

export async function isSurfaceCertifiedNotOwed(
	repo: string,
	planHead: string,
	lag: z.infer<typeof ShipPlanLagSchema>,
	liveSha: string,
): Promise<boolean> {
	if (
		lag.unreadable != null ||
		lag.commitsBehind !== 0 ||
		(lag.contractsBehind?.length ?? 0) > 0 ||
		(lag.owed?.length ?? 0) > 0
	)
		return false;
	const baseline = FullSha.safeParse(lag.deployedSha);
	if (!baseline.success) return false;
	if (
		!(await gitSucceeds(repo, [
			"cat-file",
			"-e",
			`${baseline.data}^{commit}`,
		])) ||
		!(await gitSucceeds(repo, [
			"merge-base",
			"--is-ancestor",
			baseline.data,
			"refs/remotes/origin/main",
		])) ||
		!(await gitSucceeds(repo, [
			"merge-base",
			"--is-ancestor",
			baseline.data,
			planHead,
		])) ||
		!(await gitSucceeds(repo, [
			"merge-base",
			"--is-ancestor",
			liveSha,
			"refs/remotes/origin/main",
		])) ||
		!(await gitSucceeds(repo, [
			"merge-base",
			"--is-ancestor",
			baseline.data,
			liveSha,
		]))
	)
		return false;
	return true;
}

export function planOwesCommits(
	lag: z.infer<typeof ShipPlanLagSchema>,
	commits: string[],
): boolean {
	if (lag.unreadable != null) return true;
	if ((lag.contractsBehind?.length ?? 0) > 0) return true;
	if (lag.owed?.some((item) => commits.includes(item.sha))) return true;
	if (
		typeof lag.commitsBehind === "number" &&
		lag.commitsBehind > 0 &&
		(!lag.owed || lag.owed.length < lag.commitsBehind)
	)
		return true;
	return false;
}

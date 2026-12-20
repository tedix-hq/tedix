import { gitSucceeds } from "./lane-git";
import { githubRepository } from "./lane-result";
import {
	readRunPlan,
	readShipRuns,
	shipWorkflowId,
	type ShipPlan,
	type ShipRun,
	type ShipSurfaces,
} from "./ship-plan-artifacts";

export {
	ghApiBytes,
	readShipSurfaces,
	ShipPlanLagSchema,
	ShipRunSchema,
	shipWorkflowId,
} from "./ship-plan-artifacts";

export function shipReceiptsRepository(
	source: string | undefined,
	env = process.env,
): string | undefined {
	const configured = env.TEDIX_LANE_SHIP_REPOSITORY?.trim();
	if (configured) {
		const parsed = /^[\w.-]+\/[\w.-]+$/.test(configured)
			? configured
			: githubRepository(configured);
		if (!parsed) return undefined;
		if (
			source &&
			parsed.split("/")[0]!.toLowerCase() !==
				source.split("/")[0]!.toLowerCase()
		)
			return undefined;
		return parsed;
	}
	if (source?.toLowerCase() === "tedix-hq/tedix")
		return "tedix-hq/tedix-cloud-ops";
	return undefined;
}

export async function readCertifiedShipPlan(
	repo: string,
	shipRepo: string,
	commits: string[],
	api: (path: string) => Promise<unknown>,
	readApiBytes: (path: string) => Promise<Uint8Array>,
	main = "refs/remotes/origin/main",
): Promise<{ runUrl: string; plan: ShipPlan } | { reason: string }> {
	let workflowId: number | undefined;
	try {
		workflowId = await shipWorkflowId(shipRepo, api);
	} catch (error) {
		return {
			reason: `failed to query ${shipRepo} Ship workflow (${String(error)})`,
		};
	}
	if (workflowId === undefined)
		return { reason: `${shipRepo} has no Ship workflow` };
	let runs: ShipRun[];
	try {
		runs = await readShipRuns(shipRepo, workflowId, api, {
			limit: 10,
			status: "success",
		});
	} catch (error) {
		return {
			reason: `failed to list ${shipRepo} Ship runs (${String(error)})`,
		};
	}
	let inspectedPlans = 0;
	for (const run of runs) {
		if (
			run.status !== "completed" ||
			run.conclusion !== "success" ||
			run.head_branch !== "main"
		)
			continue;
		const plan = await readRunPlan(shipRepo, run.id, api, readApiBytes);
		if (plan === undefined) continue;
		inspectedPlans++;
		if (!plan) continue;
		if (
			!(await gitSucceeds(repo, ["cat-file", "-e", `${plan.head}^{commit}`])) ||
			!(await gitSucceeds(repo, [
				"merge-base",
				"--is-ancestor",
				plan.head,
				main,
			]))
		)
			continue;
		let coversAll = true;
		for (const commit of commits) {
			if (
				!(await gitSucceeds(repo, [
					"merge-base",
					"--is-ancestor",
					commit,
					plan.head,
				]))
			) {
				coversAll = false;
				break;
			}
		}
		if (coversAll)
			return {
				runUrl: `https://github.com/${shipRepo}/actions/runs/${run.id}`,
				plan,
			};
		if (inspectedPlans >= 5) break;
	}
	return {
		reason:
			inspectedPlans > 0 && commits.length > 0
				? `no successful ${shipRepo} Ship plan covers ${commits.join(", ")}`
				: `no readable ship-plan artifact on recent successful ${shipRepo} Ship runs`,
	};
}

/** The plan of the newest Ship run on main that uploaded one, finished or not. */
export async function readLatestShipPlan(
	shipRepo: string,
	api: (path: string) => Promise<unknown>,
	readApiBytes: (path: string) => Promise<Uint8Array>,
): Promise<
	| {
			plan: ShipPlan;
			runUrl: string;
			status: string;
	  }
	| undefined
> {
	const workflowId = await shipWorkflowId(shipRepo, api);
	if (workflowId === undefined) return undefined;
	const runs = await readShipRuns(shipRepo, workflowId, api, { limit: 5 });
	for (const run of runs) {
		const plan = await readRunPlan(shipRepo, run.id, api, readApiBytes);
		if (plan)
			return {
				plan,
				runUrl: `https://github.com/${shipRepo}/actions/runs/${run.id}`,
				status: run.conclusion ?? run.status,
			};
	}
	return undefined;
}

/** Maps a private or rewritten deployed commit to its public product commit, as Ship does. */
export function publicDeployedSha(
	sha: string,
	bootstrap: ShipSurfaces["bootstrap"],
): string {
	const rewritten = bootstrap?.rewrittenShas?.[sha];
	if (rewritten) return rewritten;
	return bootstrap?.publicBootstrapCommit &&
		bootstrap.privateShas?.includes(sha)
		? bootstrap.publicBootstrapCommit
		: sha;
}

const surfaceGlob = (glob: string) =>
	new RegExp(
		`^${glob
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*\//g, "\0")
			.replace(/\*\*/g, "\u0001")
			.replace(/\*/g, "[^/]*")
			.replace(/\?/g, "[^/]")
			.replace(/\0/g, "(?:.*/)?")
			.replace(/\u0001/g, ".*")}$`,
	);

/** Ship's path rule: some include glob matches and no `!` glob does. */
export function surfacePathMatcher(globs: string[]): (path: string) => boolean {
	const includes = globs
		.filter((glob) => !glob.startsWith("!"))
		.map(surfaceGlob);
	const excludes = globs
		.filter((glob) => glob.startsWith("!"))
		.map((glob) => surfaceGlob(glob.slice(1)));
	return (path) =>
		includes.some((glob) => glob.test(path)) &&
		!excludes.some((glob) => glob.test(path));
}

/** The git log arguments whose output parseCommitFiles reads. */
export const COMMIT_FILES_LOG_ARGS = [
	"log",
	"-z",
	"--name-only",
	"--diff-merges=first-parent",
	"--no-renames",
	"--format=%x01%H",
];

export function parseCommitFiles(
	stdout: string,
): Array<{ sha: string; files: string[] }> {
	return stdout
		.split("\x01")
		.filter(Boolean)
		.map((block) => {
			const [sha = "", ...files] = block.split("\0");
			return {
				sha: sha.trim(),
				files: files.map((file) => file.replace(/^\n/, "")).filter(Boolean),
			};
		});
}

/** Commits with no file list count as owed, never as shipped, as Ship counts them. */
export function owedCommits(
	commits: Array<{ sha: string; files: string[] }>,
	paths: string[],
): string[] {
	const matches = surfacePathMatcher(paths);
	return commits
		.filter(({ files }) => files.length === 0 || files.some(matches))
		.map(({ sha }) => sha);
}

export type LiveShipOwed = {
	surface: string;
	deployedSha?: string;
	source?: string;
	owed?: number;
	note?: string;
};

export function formatLiveShipOwed(
	main: string,
	rows: LiveShipOwed[],
	latest?: {
		plan: { head: string; measuredAt?: string };
		runUrl: string;
		status: string;
	},
): string {
	return [
		`Owed per surface for machine main ${main}: commits after each surface's deployed commit that touch its paths in Ship's surfaces.json. Ship's own plan may owe fewer, as it deploys only changed build inputs.`,
		...rows.map(({ surface, deployedSha, source, owed, note }) =>
			[
				`${surface}: owed=${owed ?? "unknown"}`,
				deployedSha
					? ` (deployed ${deployedSha.slice(0, 10)}, from ${source})`
					: "",
				note ? ` ${note}` : "",
			].join(""),
		),
		latest
			? `Newest cached Ship plan: ${latest.status}, head ${latest.plan.head.slice(0, 10)}${latest.plan.measuredAt ? `, measured ${latest.plan.measuredAt}` : ""}, ${latest.runUrl}`
			: "Counts use deployed commits reported by health checks where available.",
	].join("\n");
}

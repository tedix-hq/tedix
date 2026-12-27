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

export type LatestShipPlan = {
	plan: ShipPlan;
	runUrl: string;
	status: string;
	/** Runs newer than this plan's run, whose own plans are therefore unknown. */
	newer: Array<{ runUrl: string; status: string; unreadable: boolean }>;
};

/** The plan of the newest Ship run on main with a readable one, finished or not. */
export async function readLatestShipPlan(
	shipRepo: string,
	api: (path: string) => Promise<unknown>,
	readApiBytes: (path: string) => Promise<Uint8Array>,
): Promise<LatestShipPlan | undefined> {
	const workflowId = await shipWorkflowId(shipRepo, api);
	if (workflowId === undefined) return undefined;
	const runs = await readShipRuns(shipRepo, workflowId, api, { limit: 5 });
	const newer: LatestShipPlan["newer"] = [];
	for (const run of runs) {
		const runUrl = `https://github.com/${shipRepo}/actions/runs/${run.id}`;
		const status = run.conclusion ?? run.status;
		const plan = await readRunPlan(shipRepo, run.id, api, readApiBytes);
		if (plan) return { plan, runUrl, status, newer };
		newer.push({ runUrl, status, unreadable: plan === null });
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

/** Leaves room in one machine tool answer for the path counts above the plan. */
const PLAN_REPORT_MAX_CHARS = 12_000;

const clip = (text: string, max = 160) => {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** What the plan says a surface owes; undefined when the plan does not know. */
function planOwedCount(lag: ShipPlan["lags"][number]): number | undefined {
	if (lag.unreadable != null) return undefined;
	return lag.commitsBehind ?? lag.owed?.length;
}

/** The lags Ship wrote to lag.json, never mixed with the path counts. */
export function formatShipPlan(latest: LatestShipPlan | undefined): string {
	if (!latest)
		return "Ship's own plan (lag.json): unknown. No ship-plan artifact could be read from recent Ship runs, so what Ship owes is not known to be zero.";
	const { plan, runUrl, status, newer } = latest;
	const rows = plan.lags.map((lag) => {
		const count = planOwedCount(lag);
		const contracts = lag.contractsBehind ?? [];
		return {
			head: [
				`- ${clip(lag.surface)}: plan owed=${count ?? "unknown"}`,
				lag.deployedSha ? ` (deployed ${lag.deployedSha.slice(0, 10)})` : "",
				lag.unreadable != null
					? ` unreadable: ${clip(lag.unreadable) || "no reason given"}`
					: "",
				contracts.length
					? ` contracts behind: ${clip(contracts.join(", "))}`
					: "",
			].join(""),
			entries: (lag.owed ?? []).map(
				({ sha, subject, why }) =>
					`    ${sha.slice(0, 10)} ${clip(subject ?? "no subject")}; why: ${clip(why ?? "not given")}`,
			),
			// A surface forced by a contract counts as one owed without a commit.
			total: Math.max(
				contracts.length ? 0 : (count ?? 0),
				lag.owed?.length ?? 0,
			),
			shown: 0,
		};
	});
	// Every surface keeps its line; owed commits share what is left, in turns.
	let room =
		PLAN_REPORT_MAX_CHARS -
		rows.reduce((length, { head }) => length + head.length + 50, 0);
	const deepest = Math.max(0, ...rows.map(({ entries }) => entries.length));
	for (let index = 0; index < deepest; index++)
		for (const row of rows) {
			const entry = row.entries[index];
			if (entry === undefined || row.shown !== index) continue;
			if (entry.length >= room) continue;
			room -= entry.length + 1;
			row.shown++;
		}
	return [
		`Ship's own plan (lag.json): head ${plan.head}, measured ${plan.measuredAt ? clip(plan.measuredAt) : "at an unknown time"}, run ${status}, ${runUrl}. It lists the changed build inputs owed up to that head when it was measured; that run may have deployed them since.`,
		...newer.map(
			(run) =>
				`Newer Ship run ${run.runUrl} (${run.status}): plan unknown, ${run.unreadable ? "its ship-plan artifact is unreadable" : "no ship-plan artifact was found"}.`,
		),
		...(rows.length
			? rows.flatMap(({ head, entries, total, shown }) => [
					head,
					...entries.slice(0, shown),
					...(total > shown
						? [`    ${total - shown} more owed, not listed here`]
						: []),
				])
			: ["The plan lists no surfaces, so what each owes is unknown."]),
	].join("\n");
}

export function formatLiveShipOwed(
	main: string,
	rows: LiveShipOwed[],
	latest?: LatestShipPlan,
): string {
	return [
		`Owed per surface for machine main ${main}, estimated from paths: commits after each surface's deployed commit that touch its paths in Ship's surfaces.json. Ship's own plan, below, may owe fewer, as it deploys only changed build inputs.`,
		...rows.map(({ surface, deployedSha, source, owed, note }) =>
			[
				`${surface}: owed=${owed ?? "unknown"}`,
				deployedSha
					? ` (deployed ${deployedSha.slice(0, 10)}, from ${source})`
					: "",
				note ? ` ${note}` : "",
			].join(""),
		),
		"",
		formatShipPlan(latest),
	].join("\n");
}

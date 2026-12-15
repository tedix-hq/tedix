import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as z from "zod";
import { githubRepository } from "./lane-result";
import { gitSucceeds } from "./lane-worktree";

const FullSha = z.string().regex(/^[0-9a-f]{40}$/);

export const ShipRunSchema = z.object({
	id: z.number().int().positive(),
	name: z.string(),
	status: z.string(),
	conclusion: z.string().nullable(),
	head_branch: z.string(),
	head_sha: FullSha,
});
/** The id of the target repository's Ship workflow, when it has one. */
export async function shipWorkflowId(
	target: string,
	api: (path: string) => Promise<unknown>,
): Promise<number | undefined> {
	const { workflows } = z
		.object({
			workflows: z.array(
				z.object({ id: z.number().int().positive(), name: z.string() }),
			),
		})
		.parse(await api(`repos/${target}/actions/workflows?per_page=100`));
	return workflows.find((workflow) => workflow.name === "Ship")?.id;
}

const SHIP_PLAN_MAX_BYTES = 4 * 1024 * 1024;

export const ghApiBytes = async (
	path: string,
	options?: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
): Promise<Uint8Array> =>
	(
		await promisify(execFile)("gh", ["api", path], {
			...options,
			encoding: "buffer",
			timeout: 30_000,
			maxBuffer: SHIP_PLAN_MAX_BYTES,
		})
	).stdout;

const ShipPlanArtifactSchema = z.object({
	id: z.number().int().positive(),
	name: z.string(),
	expired: z.boolean().optional(),
	size_in_bytes: z.number().int().nonnegative(),
});

export const ShipPlanLagSchema = z.object({
	surface: z.string().min(1),
	deployedSha: z.string().nullable().optional(),
	commitsBehind: z.number().int().nonnegative().nullable().optional(),
	unreadable: z.string().nullable().optional(),
	contractsBehind: z.array(z.string()).optional(),
	owed: z
		.array(
			z.object({
				sha: z.string(),
				subject: z.string().optional(),
				why: z.string().optional(),
			}),
		)
		.optional(),
});

const ShipPlanSchema = z.object({
	head: FullSha,
	measuredAt: z.string().optional(),
	lags: z.array(ShipPlanLagSchema),
});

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

async function readZipEntryText(
	bytes: Uint8Array,
	entry: string,
): Promise<string | undefined> {
	const dir = mkdtempSync(join(tmpdir(), "tedix-ship-plan-"));
	try {
		const archive = join(dir, "plan.zip");
		writeFileSync(archive, bytes);
		const { stdout } = await promisify(execFile)(
			"unzip",
			["-p", archive, entry],
			{
				encoding: "utf8",
				timeout: 5_000,
				maxBuffer: SHIP_PLAN_MAX_BYTES,
			},
		);
		return stdout;
	} catch {
		return undefined;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * The ship-plan a Ship run uploaded: undefined when it has none (yet), null
 * when its artifact cannot be read.
 */
async function readRunPlan(
	shipRepo: string,
	runId: number,
	api: (path: string) => Promise<unknown>,
	readApiBytes: (path: string) => Promise<Uint8Array>,
): Promise<z.infer<typeof ShipPlanSchema> | null | undefined> {
	let artifacts: z.infer<typeof ShipPlanArtifactSchema>[];
	try {
		artifacts = z
			.object({ artifacts: z.array(ShipPlanArtifactSchema) })
			.parse(
				await api(
					`repos/${shipRepo}/actions/runs/${runId}/artifacts?name=ship-plan&per_page=10`,
				),
			).artifacts;
	} catch {
		return undefined;
	}
	const artifact = artifacts.find(
		(item) =>
			item.name === "ship-plan" &&
			!item.expired &&
			item.size_in_bytes > 0 &&
			item.size_in_bytes <= SHIP_PLAN_MAX_BYTES,
	);
	if (!artifact) return undefined;
	let rawPlan: string | undefined;
	try {
		const bytes = await readApiBytes(
			`repos/${shipRepo}/actions/artifacts/${artifact.id}/zip`,
		);
		rawPlan = await readZipEntryText(bytes, "lag.json");
	} catch {
		rawPlan = undefined;
	}
	if (!rawPlan) return null;
	try {
		const parsed = ShipPlanSchema.safeParse(JSON.parse(rawPlan));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export async function readCertifiedShipPlan(
	repo: string,
	shipRepo: string,
	commits: string[],
	api: (path: string) => Promise<unknown>,
	readApiBytes: (path: string) => Promise<Uint8Array>,
	main = "refs/remotes/origin/main",
): Promise<
	{ runUrl: string; plan: z.infer<typeof ShipPlanSchema> } | { reason: string }
> {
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
	let runs: z.infer<typeof ShipRunSchema>[];
	try {
		runs = z
			.object({ workflow_runs: z.array(ShipRunSchema) })
			.parse(
				await api(
					`repos/${shipRepo}/actions/workflows/${workflowId}/runs?branch=main&status=success&per_page=10`,
				),
			).workflow_runs;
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

const ShipSurfacesSchema = z.object({
	bootstrap: z
		.object({
			publicBootstrapCommit: z.string().optional(),
			privateShas: z.array(z.string()).optional(),
			rewrittenShas: z.record(z.string(), z.string()).optional(),
		})
		.optional(),
	surfaces: z.record(
		z.string(),
		z.object({
			paths: z.array(z.string()),
			health: z.string().optional(),
			shaField: z.string().optional(),
		}),
	),
});
type ShipSurfaces = z.infer<typeof ShipSurfacesSchema>;

/** Ship's surface list on the ship repository's main: health URLs and input paths. */
export async function readShipSurfaces(
	shipRepo: string,
	api: (path: string) => Promise<unknown>,
): Promise<ShipSurfaces> {
	const file = z
		.object({ content: z.string(), encoding: z.literal("base64") })
		.parse(
			await api(
				`repos/${shipRepo}/contents/configuration/surfaces.json?ref=main`,
			),
		);
	return ShipSurfacesSchema.parse(
		JSON.parse(Buffer.from(file.content, "base64").toString("utf8")),
	);
}

/** The plan of the newest Ship run on main that uploaded one, finished or not. */
export async function readLatestShipPlan(
	shipRepo: string,
	api: (path: string) => Promise<unknown>,
	readApiBytes: (path: string) => Promise<Uint8Array>,
): Promise<
	| {
			plan: z.infer<typeof ShipPlanSchema>;
			runUrl: string;
			status: string;
	  }
	| undefined
> {
	const workflowId = await shipWorkflowId(shipRepo, api);
	if (workflowId === undefined) return undefined;
	const { workflow_runs: runs } = z
		.object({ workflow_runs: z.array(ShipRunSchema) })
		.parse(
			await api(
				`repos/${shipRepo}/actions/workflows/${workflowId}/runs?branch=main&per_page=5`,
			),
		);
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
			? `Newest Ship plan: ${latest.status}, head ${latest.plan.head.slice(0, 10)}${latest.plan.measuredAt ? `, measured ${latest.plan.measuredAt}` : ""}, ${latest.runUrl}`
			: "No readable Ship plan on recent Ship runs.",
	].join("\n");
}

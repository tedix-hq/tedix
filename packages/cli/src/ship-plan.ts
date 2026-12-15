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
		let artifacts: z.infer<typeof ShipPlanArtifactSchema>[];
		try {
			artifacts = z
				.object({ artifacts: z.array(ShipPlanArtifactSchema) })
				.parse(
					await api(
						`repos/${shipRepo}/actions/runs/${run.id}/artifacts?name=ship-plan&per_page=10`,
					),
				).artifacts;
		} catch {
			continue;
		}
		const artifact = artifacts.find(
			(item) =>
				item.name === "ship-plan" &&
				!item.expired &&
				item.size_in_bytes > 0 &&
				item.size_in_bytes <= SHIP_PLAN_MAX_BYTES,
		);
		if (!artifact) continue;
		inspectedPlans++;
		let rawPlan: string | undefined;
		try {
			const bytes = await readApiBytes(
				`repos/${shipRepo}/actions/artifacts/${artifact.id}/zip`,
			);
			rawPlan = await readZipEntryText(bytes, "lag.json");
		} catch {
			rawPlan = undefined;
		}
		if (!rawPlan) continue;
		let parsed: ReturnType<typeof ShipPlanSchema.safeParse>;
		try {
			parsed = ShipPlanSchema.safeParse(JSON.parse(rawPlan));
		} catch {
			continue;
		}
		if (!parsed.success) continue;
		const plan = parsed.data;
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

/** The plan measures what Ship saw at its recorded head and deployed baselines. */
export function formatShipOwed(
	plan: z.infer<typeof ShipPlanSchema>,
	main: string,
	runUrl: string,
): string {
	return [
		`Ship plan at ${plan.head} (machine main ${main})`,
		...(plan.head === main
			? []
			: ["This plan predates machine main. Current owed counts are unknown."]),
		...plan.lags.map(
			({ surface, owed, unreadable }) =>
				`${surface}: owed=${unreadable || !owed ? "unknown" : owed.length}`,
		),
		runUrl,
	].join("\n");
}

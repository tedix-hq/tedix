import * as z from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { LaneResult, LaneResultDeclaration } from "./lane-result-schema";
import {
	codexResultKeys,
	normalizeCheckVersion,
} from "./lane-result-normalize";
import { LANE_RESULT_PREFIX, type AdmittedFence } from "./lane-result-parse";

export type LaneDeferral = Extract<LaneResult, { outcome: "deferred" }>;
export type ExistingLaneResult = Extract<
	LaneResult,
	{ outcome: "already_satisfied" }
>;
type RepositoryCapableLaneResult = Extract<
	LaneResult,
	{ outcome: "completed" | "landed_unverified" }
>;

export class LaneOutcomeReadError extends Error {}

export const ciRunSchema = z.object({
	id: z.number().int().positive(),
	workflow_id: z.number().int().positive(),
	run_attempt: z.number().int().positive(),
	name: z.string(),
	status: z.string(),
	conclusion: z.string().nullable(),
	head_branch: z.string(),
	head_sha: z.string().regex(/^[a-f0-9]{40}$/),
});

export const githubRepository = (remote: string) =>
	/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
		remote,
	)?.[1];

export const command = async (
	repo: string,
	executable: string,
	args: string[],
) =>
	(
		await promisify(execFile)(executable, args, {
			cwd: repo,
			encoding: "utf8",
			timeout: 30_000,
			maxBuffer: 16 * 1024 * 1024,
		})
	).stdout.trim();

/** Verifies a result landed in another repository owned beside this checkout. */
export async function verifyRepositoryLaneResult(
	repo: string,
	result: RepositoryCapableLaneResult,
	run: (executable: string, args: string[]) => string | Promise<string> = (
		executable,
		args,
	) => command(repo, executable, args),
) {
	const repositoryProof = result.repositoryProof;
	if (!repositoryProof) throw new Error("Repository proof is required");
	const source = githubRepository(
		await run("git", ["remote", "get-url", "origin"]),
	);
	if (!source)
		throw new Error("Repository proof requires the checkout's GitHub origin");
	const target = repositoryProof.repository;
	if (
		target.split("/")[0]!.toLowerCase() !== source.split("/")[0]!.toLowerCase()
	)
		throw new Error("Repository proof must target an allowed GitHub owner");

	const { commitSha, runId, workflowName } = repositoryProof;
	const readGitHub = async (path: string): Promise<unknown> =>
		JSON.parse(await run("gh", ["api", `repos/${target}/${path}`]));
	let proof: z.infer<typeof ciRunSchema>;
	let latest: z.infer<typeof ciRunSchema>;
	let main: string;
	try {
		if (runId === undefined) {
			const { workflow_runs } = z
				.object({ workflow_runs: z.array(ciRunSchema) })
				.parse(
					await readGitHub(
						`actions/runs?branch=main&head_sha=${commitSha}&status=success&per_page=100`,
					),
				);
			const discovered = workflow_runs.find(
				(candidate) =>
					candidate.head_sha === commitSha &&
					candidate.head_branch === "main" &&
					candidate.status === "completed" &&
					candidate.conclusion === "success" &&
					(workflowName === undefined || candidate.name === workflowName),
			);
			if (!discovered)
				throw new Error(
					`No successful main workflow run found for ${commitSha}`,
				);
			proof = discovered;
		} else {
			proof = ciRunSchema.parse(await readGitHub(`actions/runs/${runId}`));
		}
		latest = z
			.object({ workflow_runs: z.array(ciRunSchema).length(1) })
			.parse(
				await readGitHub(
					`actions/workflows/${proof.workflow_id}/runs?branch=main&per_page=1`,
				),
			).workflow_runs[0]!;
		main = z
			.object({ object: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) })
			.parse(await readGitHub("git/ref/heads/main")).object.sha;
	} catch (error) {
		throw new LaneOutcomeReadError(String(error));
	}
	if (
		(runId !== undefined && proof.id !== runId) ||
		(workflowName !== undefined && proof.name !== workflowName) ||
		proof.status !== "completed" ||
		proof.conclusion !== "success" ||
		proof.head_branch !== "main" ||
		latest.id !== proof.id ||
		latest.run_attempt !== proof.run_attempt ||
		latest.status !== "completed" ||
		latest.conclusion !== "success" ||
		latest.head_sha !== proof.head_sha
	)
		throw new Error(
			"Repository proof is not the latest successful main workflow run",
		);
	for (const [ancestor, descendant] of [
		[commitSha, proof.head_sha],
		[proof.head_sha, main],
	]) {
		try {
			z
				.object({ status: z.enum(["ahead", "identical"]) })
				.parse(
					JSON.parse(
						await run("gh", [
							"api",
							`repos/${target}/compare/${ancestor}...${descendant}`,
						]),
					),
				).status;
		} catch (error) {
			if (error instanceof z.ZodError)
				throw new Error("Repository proof commits are not on target main");
			throw new LaneOutcomeReadError(String(error));
		}
	}
	return {
		mode: "repository_commit" as const,
		repository: target,
		commitSha,
		runId: proof.id,
		runAttempt: proof.run_attempt,
		runCommitSha: proof.head_sha,
		evidenceUri: `https://github.com/${target}/actions/runs/${proof.id}`,
	};
}

function checkVerdictRequirement(reviewVersion: unknown) {
	return typeof reviewVersion === "string" && reviewVersion
		? `Return outcome="review_verdict" and verdict="pass", "fail" or "cannot_judge". The runner fills in coversVersion. If you include it, it must identify ${JSON.stringify(reviewVersion)}.`
		: 'Return outcome="review_verdict" and verdict="pass", "fail" or "cannot_judge". Copy the delivery version into "coversVersion" if the Check names one.';
}

export function validateCheckResult(
	result: LaneResultDeclaration | undefined,
	reviewVersion: unknown,
) {
	if (
		result?.outcome !== "review_verdict" ||
		(typeof reviewVersion === "string" &&
			reviewVersion &&
			result.coversVersion !== undefined &&
			normalizeCheckVersion(result.coversVersion) !==
				normalizeCheckVersion(reviewVersion))
	)
		throw new Error(
			`Invalid Check result. ${checkVerdictRequirement(reviewVersion)}`,
		);
	return typeof reviewVersion === "string" && reviewVersion
		? { ...result, coversVersion: reviewVersion }
		: result;
}

export function reviewCheckResultInstruction(
	waitForDeploy: boolean,
	schemaResult: boolean,
	reviewVersion: unknown,
	fence: AdmittedFence & { contractVersion: number },
) {
	const format = schemaResult
		? "End with only the JSON object required by --output-schema. Use null for fields that do not apply."
		: "End with exactly one TEDIX_LANE_RESULT JSON line.";
	const example = JSON.stringify({
		...(schemaResult
			? Object.fromEntries(codexResultKeys.map((key) => [key, null]))
			: {}),
		...fence,
		outcome: "review_verdict",
		verdict: "pass",
		...(typeof reviewVersion === "string" && reviewVersion
			? { coversVersion: reviewVersion }
			: {}),
		evidence: "I verified the accepted outcome.",
	});
	const deploy = waitForDeploy
		? '; if the delivered commits are on main and the only unmet part is that they are not deployed or released yet, add "blocked": {"kind":"deploy","commitSha":"<full delivered commit>","surface":"<surface>"} and this check waits until that surface carries the commit, then runs again (a fix cannot deploy, so never return "fail" for that alone). For "surface" use "desktop" for a Tedix for Mac release, "cli" for a Tedix CLI release, one Ship surface such as "api", "mcp" or "os" when only that deploy proves it, or null when any Ship deploy proves it; Ship deploys never end a "desktop" or "cli" wait'
		: '; if only deployment is missing, describe it in "missing" and return "cannot_judge" without a deploy blocker';
	return (
		`This Work is an independent Check. Verify the live result yourself using the recorded evidence in the brief. Do not change files or commit. ${format} ${checkVerdictRequirement(reviewVersion)} For "pass", record what you checked in "evidence" and cite OS evidence links in "evidenceRefs". For "fail", list unmet parts of the accepted outcome in "findings". Name each class of problem once. Prefix findings that predate this Work with "[pre-existing]" and give only the ID of an open finding already listed in the brief. From the second Check on, check only what changed since the last verdict. Use "cannot_judge" only when blocked` +
		deploy +
		'; otherwise say in "missing" exactly what you lack (access, an ability, or time for data to build up, with the time from which it can be judged) and the owner decides whether to run this check again. Name a missing ability in "missingCapability" (e.g. "ci_run_read", "production_read", "live_ui") and file it as a Work Item. Never end with "someone else should check". Never use "completed", "landed_unverified", "incomplete", "commitSha" or "existingCommits" on a check. Only "fail" opens a Fix, so do not use it for missing access.' +
		`\n\nExample for a passing Check. Keep the Work and delivery fields as shown. Use your own verdict and describe what you checked.\n${schemaResult ? "" : `${LANE_RESULT_PREFIX} `}${example}`
	);
}

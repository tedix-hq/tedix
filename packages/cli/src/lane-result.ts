import * as z from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	lacksLiveProof,
	LIVE_EVIDENCE_FORMAT,
} from "@tedix/api-contract/utils/live-observation";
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
	// Kept for this proof only. A failed request throws, so it is never stored.
	const comparisons = new Map<string, boolean>();
	const contains = async (descendant: string, ancestor: string) => {
		if (descendant === ancestor) return true;
		const pair = `${ancestor}...${descendant}`;
		const known = comparisons.get(pair);
		if (known !== undefined) return known;
		try {
			const { status } = z
				.object({
					status: z.enum(["ahead", "identical", "behind", "diverged"]),
				})
				.parse(await readGitHub(`compare/${pair}`));
			const contained = status === "ahead" || status === "identical";
			comparisons.set(pair, contained);
			return contained;
		} catch (error) {
			throw new LaneOutcomeReadError(String(error));
		}
	};
	const readRuns = async (query: string) =>
		z
			.object({ workflow_runs: z.array(ciRunSchema) })
			.parse(
				await readGitHub(
					`actions/runs?branch=main&${query}status=success&per_page=100`,
				),
			).workflow_runs;
	const isGreenMainRun = (candidate: z.infer<typeof ciRunSchema>) =>
		candidate.head_branch === "main" &&
		candidate.status === "completed" &&
		candidate.conclusion === "success" &&
		(workflowName === undefined || candidate.name === workflowName);

	let main: string;
	try {
		main = z
			.object({ object: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) })
			.parse(await readGitHub("git/ref/heads/main")).object.sha;
	} catch (error) {
		throw new LaneOutcomeReadError(String(error));
	}
	if (!(await contains(main, commitSha)))
		throw new Error("Repository proof commit is not on target main");

	// Newer runs never invalidate a green run: main moves while a lane settles.
	let proof: z.infer<typeof ciRunSchema> | undefined;
	if (runId === undefined) {
		let recent: z.infer<typeof ciRunSchema>[] = [];
		try {
			proof = (await readRuns(`head_sha=${commitSha}&`)).find(
				(candidate) =>
					candidate.head_sha === commitSha && isGreenMainRun(candidate),
			);
			if (!proof) recent = await readRuns("");
		} catch (error) {
			throw new LaneOutcomeReadError(String(error));
		}
		// A fork branch can also be called main, so check a few heads, newest first.
		const heads = new Map<string, z.infer<typeof ciRunSchema>>();
		for (const candidate of recent)
			if (isGreenMainRun(candidate) && !heads.has(candidate.head_sha))
				heads.set(candidate.head_sha, candidate);
		for (const [head, candidate] of [...heads].slice(0, 5)) {
			if ((await contains(head, commitSha)) && (await contains(main, head))) {
				proof = candidate;
				break;
			}
		}
		if (!proof)
			throw new LaneOutcomeReadError(
				`No successful main workflow run contains ${commitSha}`,
			);
	} else {
		try {
			proof = ciRunSchema.parse(await readGitHub(`actions/runs/${runId}`));
		} catch (error) {
			throw new LaneOutcomeReadError(String(error));
		}
		if (proof.id !== runId || !isGreenMainRun(proof))
			throw new Error("Repository proof is not a successful main workflow run");
		if (
			!(await contains(proof.head_sha, commitSha)) ||
			!(await contains(main, proof.head_sha))
		)
			throw new Error(
				"Repository proof run does not contain the commit on target main",
			);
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

/**
 * Why a live Check's result would settle without its verdict, so the same
 * session can correct the wording instead of a second Check running.
 */
export function liveEvidenceProblem(
	result: LaneResultDeclaration,
	liveSurface: unknown,
) {
	if (
		typeof liveSurface !== "string" ||
		result.outcome !== "review_verdict" ||
		!lacksLiveProof(result)
	)
		return;
	return `No verdict can be recorded: a live Check's "pass" or "fail" needs coversVersion and "evidence" that starts "${LIVE_EVIDENCE_FORMAT}", with nothing before "Live" and nothing between the 40-character SHA and its semicolon. Words about owner evidence go after "Observed:". If you did not observe the full serving SHA, the action and the result, return verdict="cannot_judge" and never make them up.`;
}

export function reviewCheckResultInstruction(
	waitForDeploy: boolean,
	schemaResult: boolean,
	reviewVersion: unknown,
	fence: AdmittedFence & { contractVersion: number },
	liveSurface?: unknown,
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
		evidence:
			typeof liveSurface === "string"
				? LIVE_EVIDENCE_FORMAT
				: "I verified the accepted outcome.",
	});
	const deploy = waitForDeploy
		? '; if the delivered commits are on main and the only unmet part is that they are not deployed or released yet, add "blocked": {"kind":"deploy","commitSha":"<full delivered commit>","surface":"<surface>"} and this check waits until that surface carries the commit, then runs again (a fix cannot deploy, so never return "fail" for that alone). For "surface" use "desktop" for a Tedix for Mac release, "cli" for a Tedix CLI release, one Ship surface such as "api", "mcp" or "os" when only that deploy proves it, or null when any Ship deploy proves it; Ship deploys never end a "desktop" or "cli" wait'
		: '; if only deployment is missing, describe it in "missing" and return "cannot_judge" without a deploy blocker';
	return (
		`This Work is an independent Check. Verify the live result yourself using the recorded evidence in the brief. Do not change files or commit. ${format} ${checkVerdictRequirement(reviewVersion)} For "pass", record what you checked in "evidence" and cite OS evidence links in "evidenceRefs". For "fail", list unmet parts of the accepted outcome in "findings", and set "urgent" to true only when people are affected by the fault right now. Name each class of problem once. Write each finding in full, with how to see it and how to fix it: at most 4,000 characters each and 16,000 together. Prefix findings that predate this Work with "[pre-existing]" and give only the ID of an open finding already listed in the brief. From the second Check on, check only what changed since the last verdict. Use "cannot_judge" only when blocked` +
		deploy +
		'; otherwise say in "missing" exactly what you lack. If only time must pass, set "recheckAt" to the UTC time from which it can be judged (for example "2026-01-31T06:20:00Z"); Tedix runs this check again by itself then. If anything else is missing, leave "recheckAt" out and set "suppliedBy" to {"kind":"person"|"agent"|"runner","name":"<who can supply it>"}: "runner" for a runner with an ability, "agent" for an agent with a role or access, and "person" only when no agent may do it (a sign-in, consent, money or a decision that belongs to a person), because that asks the Work\'s owner. Never use "person" for a test or for collecting evidence. For "person", write "missing" as one plain sentence that names the step only that person can do. If an earlier run of this check already asked for the same thing, repeat its "missing" text word for word so nobody is asked twice. When test equipment, a test account or test data is missing, do not file Work for it: judge what you can and write each part you could not see as "Not proven" in "evidence". Return cannot_judge only when nothing you can reach shows whether the main outcome was met, and then name a missing ability in "missingCapability" (e.g. "ci_run_read", "production_read", "live_ui"). Never end with "someone else should check". Never use "completed", "landed_unverified", "incomplete", "commitSha" or "existingCommits" on a check. Only "fail" opens a Fix, so do not use it for missing access.' +
		`\n\nExample for a passing Check. Keep the Work and delivery fields as shown. Use your own verdict and describe what you checked.\n${schemaResult ? "" : `${LANE_RESULT_PREFIX} `}${example}`
	);
}

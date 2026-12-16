import * as z from "zod";
import { ListWorkApprovalInboxResultSchema } from "@tedix/api-contract/schemas/work-approvals";
import { safeParseServerResponse } from "./server-response";
import {
	ciRunSchema,
	command,
	githubRepository,
	LaneOutcomeReadError,
	type ExistingLaneResult,
} from "./lane-result";

/** The approval ledger pins criteria separately from the accepted outcome text. */
const CiRecoveryCriteriaSchema = z.strictObject({
	contractVersion: z.number().int().positive(),
	outcomeText: z.string().min(1).max(2000),
	repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
	workflowId: z.number().int().positive(),
	workflowName: z.string().min(1).max(300),
	workflowPath: z.string().regex(/^\.github\/workflows\/[\w.-]+\.ya?ml$/),
	runId: z.number().int().positive(),
	runAttempt: z.number().int().positive(),
	runName: z.string().min(1).max(300),
	runCommitSha: z.string().regex(/^[a-f0-9]{40}$/),
	minimumCommit: z.string().regex(/^[a-f0-9]{40}$/),
	// Push gates cannot stand in for scheduled or explicitly requested full runs.
	event: z.enum(["schedule", "workflow_dispatch"]),
	requiredJobs: z.array(z.string().min(1).max(300)).min(1).max(500),
});

export async function verifyExistingLaneResult(
	repo: string,
	result: ExistingLaneResult,
	run: (executable: string, args: string[]) => string | Promise<string> = (
		executable,
		args,
	) => command(repo, executable, args),
	authorization?: { orgId: string; response: unknown },
) {
	const approval = safeParseServerResponse(
		ListWorkApprovalInboxResultSchema.extend({
			data: z.array(
				ListWorkApprovalInboxResultSchema.shape.data.element.pick({
					proposal: true,
					effectiveStatus: true,
					decision: true,
				}),
			),
		}),
		authorization?.response,
	);
	if (!approval.success)
		throw new LaneOutcomeReadError(
			"CI recovery approval receipt is unavailable",
		);
	const rows = approval.data;
	const row = rows.data[0];
	if (
		rows.hasMore ||
		rows.nextCursor !== null ||
		rows.data.length !== 1 ||
		!row ||
		row.proposal.id !== result.ciApprovalId ||
		row.proposal.orgId !== authorization?.orgId ||
		row.proposal.workItemId !== result.workItemId ||
		row.proposal.workItemVersion !== result.workVersion ||
		row.proposal.action !== "admission" ||
		row.proposal.authorityKey !== "ci:recovery" ||
		row.effectiveStatus !== "approved" ||
		row.proposal.status !== "approved" ||
		row.decision?.decision !== "approved" ||
		row.decision.proposalId !== row.proposal.id ||
		row.decision.resolvedProposalVersion !== row.proposal.version ||
		row.decision.deciderType !== row.proposal.approverType ||
		row.decision.deciderId !== row.proposal.approverId
	)
		throw new Error(
			"CI recovery requires the exact approved Work revision receipt",
		);
	const criteria = CiRecoveryCriteriaSchema.parse(
		row.proposal.proposal.ciRecovery,
	);
	if (
		criteria.contractVersion !== result.contractVersion ||
		criteria.outcomeText !== result.outcomeText ||
		criteria.runId !== result.runId ||
		criteria.workflowName !== result.workflowName ||
		criteria.minimumCommit !== result.minimumCommit
	)
		throw new Error("CI recovery declaration differs from approved criteria");
	const repository = githubRepository(
		await run("git", ["remote", "get-url", "origin"]),
	);
	if (repository !== criteria.repository)
		throw new Error("CI recovery approval does not match the checkout origin");
	let proof;
	let workflow;
	let jobs;
	let latestFullRuns;
	const fullRunSchema = ciRunSchema.extend({
		event: z.string(),
		path: z.string(),
		run_number: z.number().int().positive(),
	});
	try {
		await run("git", [
			"fetch",
			"--no-tags",
			"origin",
			"refs/heads/main:refs/remotes/origin/main",
		]);
		proof = fullRunSchema.parse(
			JSON.parse(
				await run("gh", [
					"api",
					`repos/${repository}/actions/runs/${result.runId}`,
				]),
			),
		);
		workflow = z
			.object({ id: z.number(), name: z.string(), path: z.string() })
			.parse(
				JSON.parse(
					await run("gh", [
						"api",
						`repos/${repository}/actions/workflows/${criteria.workflowId}`,
					]),
				),
			);
		latestFullRuns = (
			await Promise.all(
				["schedule", "workflow_dispatch"].map(
					async (event) =>
						z
							.object({ workflow_runs: z.array(fullRunSchema).max(1) })
							.parse(
								JSON.parse(
									await run("gh", [
										"api",
										`repos/${repository}/actions/workflows/${criteria.workflowId}/runs?branch=main&event=${event}&per_page=1`,
									]),
								),
							).workflow_runs,
				),
			)
		).flat();
		// Read this attempt only; a successful job from an earlier attempt is not proof.
		jobs = z
			.object({
				total_count: z.number().int().nonnegative(),
				jobs: z.array(
					z.object({
						name: z.string(),
						status: z.string(),
						conclusion: z.string().nullable(),
					}),
				),
			})
			.parse(
				JSON.parse(
					await run("gh", [
						"api",
						"--paginate",
						"--slurp",
						`repos/${repository}/actions/runs/${result.runId}/attempts/${criteria.runAttempt}/jobs?per_page=100`,
					]),
				).reduce(
					(
						all: { total_count: number; jobs: unknown[] },
						page: { total_count: number; jobs: unknown[] },
					) => ({
						total_count: page.total_count,
						jobs: [...all.jobs, ...page.jobs],
					}),
					{ total_count: 0, jobs: [] },
				),
			);
	} catch (error) {
		throw new LaneOutcomeReadError(String(error));
	}
	const sha = proof.head_sha;
	if (
		!latestFullRuns.some(
			(latest) =>
				latest.id === proof.id &&
				latest.run_attempt === proof.run_attempt &&
				latest.head_sha === sha &&
				latest.status === "completed" &&
				latest.conclusion === "success",
		) ||
		latestFullRuns.some(
			(latest) =>
				latest.run_number > proof.run_number ||
				(latest.run_number === proof.run_number && latest.id !== proof.id),
		) ||
		proof.id !== criteria.runId ||
		proof.workflow_id !== criteria.workflowId ||
		proof.run_attempt !== criteria.runAttempt ||
		proof.name !== criteria.runName ||
		proof.event !== criteria.event ||
		proof.path !== criteria.workflowPath ||
		workflow.id !== criteria.workflowId ||
		workflow.name !== criteria.workflowName ||
		workflow.path !== criteria.workflowPath ||
		sha !== criteria.runCommitSha ||
		proof.status !== "completed" ||
		proof.conclusion !== "success" ||
		proof.head_branch !== "main" ||
		jobs.total_count !== jobs.jobs.length ||
		criteria.requiredJobs.some((name) => {
			const matches = jobs.jobs.filter((job) => job.name === name);
			return (
				matches.length !== 1 ||
				matches[0]!.status !== "completed" ||
				matches[0]!.conclusion !== "success"
			);
		})
	)
		throw new Error(
			"CI recovery does not match the approved successful full-run identity and jobs",
		);
	for (const [ancestor, descendant] of [
		[result.commitSha, sha],
		[criteria.minimumCommit, sha],
		[sha, "refs/remotes/origin/main"],
	]) {
		try {
			await run("git", ["merge-base", "--is-ancestor", ancestor!, descendant!]);
		} catch {
			throw new Error(
				"Existing CI commits do not satisfy the accepted ancestry",
			);
		}
	}
	return {
		mode: "verified_existing" as const,
		commitSha: result.commitSha,
		runId: result.runId,
		runAttempt: proof.run_attempt,
		runCommitSha: sha,
		evidenceUri: `https://github.com/${repository}/actions/runs/${result.runId}`,
		rootCause: result.rootCause,
		ciApprovalId: result.ciApprovalId,
	};
}

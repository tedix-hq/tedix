import {
	type ConnectedRepository,
	type RepositoryReader,
	RepositoryReadError,
	RepositoryReadLimitError,
} from "./repository-read-client";
import { clip, fenced } from "./repository-read-formatters";

const CI_RUNS = 50;
export const CI_WORKFLOWS = 20;
export const CI_FAILED_RUNS = 5;
export const CI_FAILED_JOBS = 5;
export const CI_ANNOTATED_JOBS = 8;
export const CI_ERRORS_PER_JOB = 5;
export const CI_ERROR_CHARS = 300;
export const WORKFLOW_RUNS = 10;

export async function readRepositoryCi(
	{ get, repoPath, resolveSha }: RepositoryReader,
	auth: ConnectedRepository,
	sha: string | undefined,
	workflow: string | undefined,
) {
	if (workflow) return workflowRuns(workflow);
	const full = await resolveSha(
		auth,
		sha?.toLowerCase() ?? auth.branch ?? "HEAD",
	);
	const runsResponse = await get(auth, `${repoPath(auth)}/actions/runs`, {
		query: { head_sha: full, per_page: String(CI_RUNS) },
	});
	const runs =
		(
			(await runsResponse.readJson()) as {
				workflow_runs?: {
					id: number;
					name?: string | null;
					workflow_id?: number;
					path?: string | null;
					status?: string | null;
					conclusion?: string | null;
					html_url?: string;
					run_started_at?: string | null;
				}[];
			}
		).workflow_runs ?? [];
	// Runs arrive newest first; keep the newest run of each workflow.
	const newest = new Map<string, (typeof runs)[number]>();
	for (const run of runs) {
		const key = String(run.workflow_id ?? run.name ?? run.id);
		if (!newest.has(key)) newest.set(key, run);
	}
	const kept = [...newest.values()].slice(0, CI_WORKFLOWS);
	const failed = (conclusion: string | null | undefined) =>
		conclusion === "failure" ||
		conclusion === "timed_out" ||
		conclusion === "startup_failure";
	let failedRuns = 0;
	let annotatedJobs = 0;
	const workflows = [];
	for (const run of kept) {
		const entry: {
			workflow: string;
			file: string | null;
			status: string;
			result: string | null;
			startedAt: string | null;
			url: string | null;
			failedJobs?: {
				name: string;
				failedSteps: string[];
				firstErrors?: string;
			}[];
		} = {
			workflow: clip(run.name ?? "workflow", 200),
			file: workflowFile(run.path),
			status: run.status ?? "unknown",
			result: run.conclusion ?? null,
			startedAt: run.run_started_at ?? null,
			url: run.html_url ?? null,
		};
		if (failed(run.conclusion) && failedRuns < CI_FAILED_RUNS) {
			failedRuns++;
			const jobsResponse = await get(
				auth,
				`${repoPath(auth)}/actions/runs/${run.id}/jobs`,
				{ query: { filter: "latest", per_page: "100" } },
			);
			const jobs = (
				(
					(await jobsResponse.readJson()) as {
						jobs?: {
							id: number;
							name?: string;
							conclusion?: string | null;
							steps?: { name?: string; conclusion?: string | null }[];
						}[];
					}
				).jobs ?? []
			)
				.filter((job) => failed(job.conclusion))
				.slice(0, CI_FAILED_JOBS);
			entry.failedJobs = [];
			for (const job of jobs) {
				const item: NonNullable<typeof entry.failedJobs>[number] = {
					name: clip(job.name ?? "job", 200),
					failedSteps: (job.steps ?? [])
						.filter((step) => failed(step.conclusion))
						.slice(0, 10)
						.map((step) => clip(step.name ?? "step", 200)),
				};
				if (annotatedJobs < CI_ANNOTATED_JOBS) {
					annotatedJobs++;
					const errors = await firstErrors(job.id);
					if (errors) item.firstErrors = fenced(errors);
				}
				entry.failedJobs.push(item);
			}
		}
		workflows.push(entry);
	}
	const overall =
		workflows.length === 0
			? "no_runs"
			: workflows.some((w) => failed(w.result))
				? "failing"
				: workflows.some((w) => w.status !== "completed")
					? "running"
					: "passing";
	return {
		kind: "ci_status" as const,
		repository: auth.name,
		sha: full,
		overall,
		truncated: newest.size > kept.length || runs.length === CI_RUNS,
		workflows,
	};

	/** The newest runs of one workflow file, for a commit or the default branch. */
	async function workflowRuns(workflow: string) {
		const full = sha ? await resolveSha(auth, sha.toLowerCase()) : null;
		const branch = full ? null : (auth.branch ?? (await defaultBranch()));
		const response = await get(
			auth,
			`${repoPath(auth)}/actions/workflows/${encodeURIComponent(workflow)}/runs`,
			{
				query: {
					...(full ? { head_sha: full } : { branch: branch! }),
					exclude_pull_requests: "true",
					per_page: String(WORKFLOW_RUNS),
				},
			},
		);
		const runs =
			(
				(await response.readJson()) as {
					workflow_runs?: {
						name?: string | null;
						head_sha?: string;
						head_branch?: string | null;
						event?: string;
						status?: string | null;
						conclusion?: string | null;
						html_url?: string;
						created_at?: string;
						run_number?: number;
					}[];
				}
			).workflow_runs ?? [];
		return {
			kind: "workflow_runs" as const,
			repository: auth.name,
			workflow,
			...(full ? { sha: full } : { branch }),
			runs: runs.slice(0, WORKFLOW_RUNS).map((run) => ({
				workflow: clip(run.name ?? workflow, 200),
				runNumber: run.run_number ?? null,
				headSha: run.head_sha ?? null,
				branch: run.head_branch ?? null,
				event: run.event ?? null,
				status: run.status ?? "unknown",
				result: run.conclusion ?? null,
				createdAt: run.created_at ?? null,
				url: run.html_url ?? null,
			})),
		};
	}

	async function defaultBranch(): Promise<string> {
		const response = await get(auth, repoPath(auth));
		const branch = ((await response.readJson()) as { default_branch?: string })
			.default_branch;
		if (!branch)
			throw new RepositoryReadError(
				"The default branch of the repository could not be read.",
			);
		return branch;
	}

	/** The first errors a failed job reported, or null when it reported none. */
	async function firstErrors(jobId: number): Promise<string | null> {
		let annotations: {
			annotation_level?: string;
			message?: string;
			path?: string;
			start_line?: number;
		}[];
		try {
			const response = await get(
				auth,
				`${repoPath(auth)}/check-runs/${jobId}/annotations`,
				{ query: { per_page: "30" } },
			);
			annotations = (await response.readJson()) as typeof annotations;
		} catch (error) {
			if (error instanceof RepositoryReadLimitError) throw error;
			// The job names are still worth returning without their errors.
			return null;
		}
		const lines = annotations
			.filter((annotation) => annotation.annotation_level === "failure")
			.slice(0, CI_ERRORS_PER_JOB)
			.map((annotation) => {
				const where =
					annotation.path && !annotation.path.startsWith(".github")
						? `${clip(annotation.path, 200)}:${annotation.start_line ?? 0}: `
						: "";
				return `${where}${clip(annotation.message ?? "", CI_ERROR_CHARS)}`;
			});
		return lines.length > 0 ? lines.join("\n") : null;
	}
}

/** The file name of a run's workflow, without its directory or ref. */
function workflowFile(path: string | null | undefined): string | null {
	const file = path?.split("@")[0]?.split("/").at(-1);
	return file ? clip(file, 200) : null;
}

import {
	parseRepoCommitRevisionExpectation,
	type RepoCommitRevisionExpectation,
} from "@tedix/api-contract/schemas/repo-commit-write";
import { GH_API, isSha } from "./repo-api";
import { RepoNotFoundError, RepoStaleRevisionError } from "./repo-errors";
import { ghFetch } from "./repo-github-fetch";
import { encodePathish, encodeSegment } from "./repo-selection";

/** Snapshot refs without creating any Git object or publishing a branch. */
export async function readRepoRevisionExpectation(
	input: {
		owner: string;
		repo: string;
		baseRef: string;
		branch: string;
		token: string;
	},
	reviewedBaseSha?: string,
): Promise<RepoCommitRevisionExpectation> {
	const prefix = `${GH_API}/repos/${encodeSegment(input.owner)}/${encodeSegment(input.repo)}`;
	const base = isSha(input.baseRef)
		? await ghFetch<{ sha: string }>(
				`${prefix}/git/commits/${input.baseRef}`,
				input.token,
			)
		: await ghFetch<{ object: { sha: string } }>(
				`${prefix}/git/ref/heads/${encodePathish(input.baseRef)}`,
				input.token,
			);
	const baseSha = "object" in base ? base.object.sha : base.sha;
	if (reviewedBaseSha !== undefined && baseSha !== reviewedBaseSha)
		throw new RepoStaleRevisionError();
	let targetSha: string | null;
	if (!isSha(input.baseRef) && input.baseRef === input.branch)
		targetSha = baseSha;
	else {
		try {
			const target = await ghFetch<{ object: { sha: string } }>(
				`${prefix}/git/ref/heads/${encodePathish(input.branch)}`,
				input.token,
			);
			targetSha = target.object.sha;
		} catch (error) {
			if (!(error instanceof RepoNotFoundError)) throw error;
			targetSha = null;
		}
	}
	const expectation = parseRepoCommitRevisionExpectation({
		baseSha,
		targetSha,
	});
	if (!expectation) throw new Error("Invalid repository revision response");
	return expectation;
}

export async function assertRepoRevisions(
	input: Parameters<typeof readRepoRevisionExpectation>[0],
	expected: RepoCommitRevisionExpectation,
) {
	const actual = await readRepoRevisionExpectation(input);
	if (
		actual.baseSha !== expected.baseSha ||
		actual.targetSha !== expected.targetSha
	)
		throw new RepoStaleRevisionError();
}

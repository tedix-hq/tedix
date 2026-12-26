/**
 * Counts files that name a billing read, or quote its answer, in the newest
 * version of every agent's repository (Work bb615848): its memory, daily logs,
 * saved files and workspace snapshots. A quoted answer is replaced in a new
 * commit. The version before it keeps the original, and no tool opens that:
 * every read of a repository fetches the newest version only.
 */
import { cleanSavedText } from "@tedix/api-contract/utils/withhold-quoting-rows";
import { namesBillingRead } from "@tedix/api-contract/utils/withheld-billing";
import {
	artifactsRepoDescriptionForTediSlug,
	TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
} from "./artifacts-contract";

export interface RepositoryCounts {
	repositories: number;
	files: number;
	rows: number;
	quoting: number;
	cleaned: number;
	/** Repositories too large to read here. */
	skipped: number;
	/** Repositories that could not be read or saved. */
	failed: number;
	next: string | null;
}

/** As downloaded; unpacked, a repository takes several times as much. */
const REPOSITORY_BYTES = 10 * 1024 * 1024;

interface RepositoryFile {
	path: string;
	content: string;
}

const isAgentRepository = (repo: { description: string | null }) =>
	repo.description?.startsWith(artifactsRepoDescriptionForTediSlug("")) ??
	false;

/** One repository a call, so a large one is alone in memory. */
export async function countRepositoryPage(
	artifacts: Pick<Artifacts, "list">,
	cursor: string | undefined,
	git: {
		read(name: string): Promise<RepositoryFile[]>;
		save(name: string, files: RepositoryFile[]): Promise<unknown>;
	},
): Promise<RepositoryCounts> {
	const page = await artifacts.list({ limit: 1, ...(cursor && { cursor }) });
	const counts: RepositoryCounts = {
		repositories: 0,
		files: 0,
		rows: 0,
		quoting: 0,
		cleaned: 0,
		skipped: 0,
		failed: 0,
		next: page.repos.length ? (page.cursor ?? null) : null,
	};
	for (const repo of page.repos) {
		counts.repositories++;
		try {
			const files = await git.read(repo.name);
			counts.files += files.length;
			const named = files.filter(({ content }) => namesBillingRead(content));
			const cleaned = named.flatMap(({ path, content }) => {
				const next = cleanSavedText(content);
				return next === content ? [] : [{ path, content: next }];
			});
			counts.rows += named.length;
			counts.quoting += cleaned.length;
			if (!cleaned.length || !isAgentRepository(repo) || repo.readOnly)
				continue;
			// Fails when the agent saves in between; the next count tries again.
			await git.save(repo.name, cleaned);
			counts.cleaned += cleaned.length;
		} catch (error) {
			if (error instanceof Error && error.name === "RepositoryTooLargeError") {
				counts.skipped++;
				continue;
			}
			counts.failed++;
			console.warn(
				JSON.stringify({
					signal: "billing_figures.repository_failed",
					error: error instanceof Error ? error.name : "unknown",
				}),
			);
		}
	}
	return counts;
}

export async function countRepositoryBillingReads(
	env: Cloudflare.Env,
	cursor?: string,
): Promise<RepositoryCounts> {
	const [{ commitDailyLogs }, { readAllFilesFromExistingRepo }] =
		await Promise.all([
			import("./artifacts-git"),
			import("./artifacts-git-read"),
		]);
	const scope = {
		artifacts: env.ARTIFACTS,
		accountId: env.CF_ACCOUNT_ID,
		namespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
	};
	return countRepositoryPage(env.ARTIFACTS, cursor, {
		read: (name) =>
			readAllFilesFromExistingRepo(
				scope.artifacts,
				scope.accountId,
				scope.namespace,
				name,
				REPOSITORY_BYTES,
			),
		save: (name, files) =>
			commitDailyLogs({
				...scope,
				assertReady: async () => {},
				tediId: name,
				slug: name,
				files,
				message: "withhold quoted billing answers",
			}),
	});
}

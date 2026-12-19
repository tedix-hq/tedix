import type { WorkstationRepoStrategy } from "@tedix/api-contract/schemas/workstation-profile";
import type { TediConfig } from "../types";
import type { RepoSyncOptions } from "./repo-sync";

export function shellSingleQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function assertSafePathSegment(value: string, label: string): string {
	if (!/^[A-Za-z0-9._-]+$/.test(value)) {
		throw new Error(`Unsafe ${label} in repository URL: ${value}`);
	}
	return value;
}

export function normalizeReposRoot(reposRoot: string): string {
	const normalized = reposRoot.replace(/\/+$/g, "");
	if (!normalized.startsWith("/") || normalized.split("/").includes("..")) {
		throw new Error(`Invalid repository root: ${reposRoot}`);
	}
	return normalized;
}

function deriveRepoWorkdir(repoUrl: string, reposRoot: string): string {
	const url = new URL(repoUrl);
	const parts = url.pathname
		.replace(/^\/+|\/+$/g, "")
		.replace(/\.git$/i, "")
		.split("/")
		.filter(Boolean);
	if (parts.length < 2) {
		throw new Error(`Cannot derive repository worktree path from ${repoUrl}`);
	}
	const owner = assertSafePathSegment(parts[parts.length - 2]!, "owner");
	const repo = assertSafePathSegment(parts[parts.length - 1]!, "repo");
	return `${reposRoot}/${owner}/${repo}`;
}

function validateRepoWorkdir(workdir: string, reposRoot: string): string {
	const rootPrefix = `${reposRoot}/`;
	if (!workdir.startsWith(rootPrefix)) {
		throw new Error(`Repository worktree path must live under ${reposRoot}`);
	}
	if (workdir.split("/").includes("..")) {
		throw new Error("Repository worktree path must not contain '..'");
	}
	const segments = workdir.slice(rootPrefix.length).split("/");
	if (segments.some((segment) => segment === "" || segment === ".")) {
		throw new Error(
			"Repository worktree path must not contain empty or '.' segments",
		);
	}
	return workdir;
}

export function resolveRepoWorkdir(
	repo: NonNullable<TediConfig["repoConfig"]>,
	reposRoot: string,
	workdirSource: NonNullable<RepoSyncOptions["workdirSource"]>,
): string {
	return validateRepoWorkdir(
		workdirSource === "derived"
			? deriveRepoWorkdir(repo.repoUrl, reposRoot)
			: repo.worktreePath || deriveRepoWorkdir(repo.repoUrl, reposRoot),
		reposRoot,
	);
}

export function repoMarkerContent(
	tediConfig: TediConfig,
	repo: NonNullable<TediConfig["repoConfig"]>,
	repoStrategy: WorkstationRepoStrategy,
	workdir: string,
): string {
	return `${JSON.stringify(
		{
			tediId: tediConfig.id,
			slug: tediConfig.slug,
			repoUrl: repo.repoUrl,
			branch: repo.branch || "main",
			canonicalPath: workdir,
			repoStrategy,
		},
		null,
		2,
	)}\n`;
}

export function validateRepoBranch(branch: string): string {
	if (
		!branch ||
		branch.startsWith("-") ||
		branch.startsWith("/") ||
		branch.endsWith("/") ||
		branch.endsWith(".lock") ||
		branch.includes("..") ||
		branch.includes("@{") ||
		branch.includes("\\") ||
		!/^[A-Za-z0-9._/-]+$/.test(branch)
	) {
		throw new Error(`Unsafe repository branch: ${branch}`);
	}
	return branch;
}

import { runInspectionProcess } from "./lane-repository-inspection-process";

/** Normalize a Git remote URL to its `owner/name` identity. */
function remoteRepositoryIdentity(url: string): string | undefined {
	const ssh = /^[^@\s]+@[^:\s]+:(.+)$/.exec(url.trim());
	const https = /^https?:\/\/[^/\s]+\/(.+)$/.exec(url.trim());
	const path = (ssh?.[1] ?? https?.[1])
		?.replace(/\.git$/, "")
		.replace(/\/+$/, "");
	return path?.toLowerCase();
}

export async function originIdentity(
	repo: string,
): Promise<string | undefined> {
	const remote = await runInspectionProcess(
		["git", "-C", repo, "remote", "get-url", "origin"],
		8 * 1024,
	).catch(() => undefined);
	if (!remote || remote.exitCode !== 0) return undefined;
	return remoteRepositoryIdentity(remote.stdout);
}

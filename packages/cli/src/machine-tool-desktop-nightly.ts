import { MACHINE_TOOL_RESULT_MAX_CHARS } from "@tedix/api-contract/schemas/machine-constants";
import { scrubText } from "@tedix/context-core/trace-safety";
import {
	desktopNightlyPointerUrl,
	readReleaseManifest,
} from "@tedix/worker-kit/release-manifest-read";
import type { machineToolCommands } from "./machine-tool-commands";

export async function readDesktopNightlyDiff(
	git: ReturnType<typeof machineToolCommands>["git"],
	fetchRelease?: typeof fetch,
): Promise<string> {
	const [release, main] = await Promise.all([
		readReleaseManifest({ url: desktopNightlyPointerUrl }, fetchRelease),
		git(["ls-remote", "--exit-code", "origin", "refs/heads/main"]),
	]);
	const mainSha =
		main.status === 0
			? /^([0-9a-f]{40})\trefs\/heads\/main$/.exec(main.stdout.trimEnd())?.[1]
			: undefined;
	const published = release?.status === "verified" ? release : undefined;
	const sample = {
		cutoffUtc: new Date().toISOString(),
		latestUrl: desktopNightlyPointerUrl,
		manifestUrl: published?.manifestUrl,
		version: published?.version,
		publishedSha: published?.sourceSha,
		mainSha,
	};
	const unavailable = (reason: string) =>
		JSON.stringify({ status: "unavailable", ...sample, reason });
	if (!published)
		return unavailable(
			release?.status === "unverified"
				? release.reason
				: "The published Nightly could not be verified.",
		);
	if (!mainSha) return unavailable("Could not sample origin main.");

	const publishedSha = published.sourceSha;
	const [publishedObject, mainObject] = await Promise.all([
		git(["cat-file", "-t", publishedSha]),
		git(["cat-file", "-t", mainSha]),
	]);
	if (mainObject.status !== 0 || mainObject.stdout.trim() !== "commit")
		return unavailable("The sampled main commit is missing from this machine.");
	if (
		publishedObject.status !== 0 ||
		publishedObject.stdout.trim() !== "commit"
	)
		return unavailable(
			"The published Nightly commit is missing from this machine.",
		);

	const ancestor = await git([
		"merge-base",
		"--is-ancestor",
		publishedSha,
		mainSha,
	]);
	if (ancestor.status === 1) {
		const shallow = await git(["rev-parse", "--is-shallow-repository"]);
		if (shallow.status === 0 && shallow.stdout.trim() === "false")
			return unavailable(
				"The published Nightly commit is not an ancestor of sampled main.",
			);
	}
	if (ancestor.status !== 0)
		return unavailable(
			"Could not verify ancestry with this machine's Git history.",
		);

	const diff = await git([
		"diff",
		"--name-status",
		"-M",
		publishedSha,
		mainSha,
		"--",
		"apps/desktop/",
	]);
	if (diff.status !== 0)
		return unavailable("Git could not read the Desktop diff.");

	const report = JSON.stringify({
		status: "verified",
		...sample,
		nameStatus: diff.stdout,
	});
	if (report.length > MACHINE_TOOL_RESULT_MAX_CHARS)
		return unavailable(
			"The exact Desktop diff exceeds the machine tool result limit.",
		);
	if (scrubText(report) !== report)
		return unavailable(
			"The exact Desktop diff could not pass the machine tool's secret filter.",
		);
	return report;
}

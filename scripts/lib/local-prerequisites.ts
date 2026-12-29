import { spawnSync } from "node:child_process";

/** The oldest Bun that reads this repository's lockfile. */
const MIN_BUN = "1.4.0";
const NODE_VERSIONS = "^22.23.4 || ^24.22.0 || ^26.12.0";
const NODE_HELP =
	"Tedix needs Node.js 22.23.4+, 24.22+ or 26.12+ (within those majors): https://nodejs.org/en/download";

function bunProblem(version: string): string | null {
	if (Bun.semver.satisfies(version, `>=${MIN_BUN}`)) return null;
	return `Bun ${version} is too old. Tedix needs Bun ${MIN_BUN} or newer: run \`bun upgrade\`.`;
}

/** `runtime` is what `node` reports about itself, or null without an answer. */
export function nodeProblem(
	runtime: { node: string; bun: string | null } | null,
): string | null {
	if (!runtime) return `Node.js is not installed. ${NODE_HELP}`;
	if (runtime.bun)
		return `The \`node\` command here is Bun standing in for Node.js. ${NODE_HELP}`;
	if (Bun.semver.satisfies(runtime.node, NODE_VERSIONS)) return null;
	return `Node.js ${runtime.node} does not work with Tedix. ${NODE_HELP}`;
}

function nodeRuntime(): { node: string; bun: string | null } | null {
	const result = spawnSync(
		"node",
		[
			"-p",
			"JSON.stringify({ node: process.versions.node, bun: process.versions.bun ?? null })",
		],
		// A busy Mac checks a new program for several seconds first.
		{ encoding: "utf8", timeout: 60_000 },
	);
	try {
		return result.status === 0 ? JSON.parse(result.stdout) : null;
	} catch {
		return null;
	}
}

export function dockerProblem(
	info: { missing: boolean; ok: boolean; stderr: string },
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (info.ok) return null;
	if (info.missing)
		return "Docker is not installed. Tedix keeps its data in a PostgreSQL container: https://docs.docker.com/get-started/get-docker/\n  Already have PostgreSQL 17? See https://docs.tedix.dev/getting-started#run-without-docker";
	if (info.stderr.includes("permission denied"))
		return "Docker is running, but your user may not use it. On Linux, run `sudo usermod -aG docker $USER`, then sign out and in again.";
	return platform === "linux"
		? "Docker is installed but not running. Start it: `sudo systemctl start docker`"
		: "Docker is installed but not running. Open Docker Desktop, or start OrbStack or Colima, and wait until it is ready.";
}

function dockerInfo() {
	const result = spawnSync("docker", ["info", "--format", "{{.ID}}"], {
		encoding: "utf8",
		timeout: 30_000,
	});
	const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
	return {
		missing: code === "ENOENT",
		ok: result.status === 0,
		stderr: result.stderr ?? "",
	};
}

/**
 * Everything a person still has to install or start, all at once. This file
 * must not import a package: it runs before the first install.
 */
export function missingPrerequisites(options: { docker: boolean }): string[] {
	return [
		bunProblem(Bun.version),
		nodeProblem(nodeRuntime()),
		options.docker ? dockerProblem(dockerInfo()) : null,
	].filter((problem) => problem !== null);
}

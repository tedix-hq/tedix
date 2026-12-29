/**
 * The container that code written by a tedi runs in on the owner's Mac: no
 * network, no mounted folders, no credentials and an unprivileged user, with
 * the packages of origin/main's lockfile. assigned-checks.ts judges a tedi's
 * commits in it; packages/cli/src/attempt-container.ts runs a tedi's own tests,
 * formatting and lint gates in it.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { detachedGitEnv } from "../oss/git-env";
import { TIMED_OUT } from "./push-timeout";

export const CONTAINER_WORK = "/work";
export const CONTAINER_USER = "65534:65534";
export const CONTAINER_LABEL = "dev.tedix.assigned-checks";
const IMAGES = {
	checks: "tedix-assigned-checks:dependencies",
	command: "tedix-assigned-checks:command",
};

/** What every container that runs a tedi's code is started with. */
export const CONTAINER_LIMITS = [
	"--network=none",
	"--cap-drop=ALL",
	"--security-opt=no-new-privileges",
	`--user=${CONTAINER_USER}`,
	"--pids-limit=2048",
	"--shm-size=512m",
	"--memory=4g",
	"--memory-swap=4g",
	// Short of memory, Docker stops a check before the owner's containers.
	"--oom-score-adj=1000",
	"--env=HOME=/tmp",
	"--env=NO_COLOR=1",
	"--env=FORCE_COLOR=0",
	"--env=DO_NOT_TRACK=1",
	"--env=GIT_TERMINAL_PROMPT=0",
	"--env=GIT_ADVICE=0",
	// Docker's own settings may hold a proxy address with a password.
	...["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "ALL_PROXY", "NO_PROXY"]
		.flatMap((key) => [key, key.toLowerCase()])
		.map((key) => `--env=${key}=`),
];

/** Why nothing could run in the container. It says nothing about the change. */
export class SandboxUnavailable extends Error {
	constructor(
		message: string,
		/** The message without Docker's own words, which differ on every try. */
		readonly summary = message,
		readonly timedOut = false,
	) {
		super(message);
	}
}

export type Exit = {
	status: number | null;
	output: string;
	ms: number;
	/** Docker itself gave no answer in time. */
	stalled?: true;
};

// Built from origin/main's manifests and lockfile alone, with the network on,
// before any of the candidate's bytes are in reach.
const dockerfile = (bun: string) => `FROM docker.io/oven/bun:${bun}-slim AS bun
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS checks
RUN printf 'Acquire::Retries "5";\\nAcquire::http::Pipeline-Depth "0";\\n' > /etc/apt/apt.conf.d/90retries && apt-get update && apt-get install -y --no-install-recommends ca-certificates git locales postgresql-17 procps python3 ripgrep unzip zip && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx && git config --system safe.directory '*' && git config --system init.defaultBranch main
WORKDIR ${CONTAINER_WORK}
# Tests get a private Postgres; they normally start one through Docker.
RUN localedef -i en_US -f UTF-8 en_US.UTF-8 && install -d -o nobody /srv/postgres && setpriv --reuid=65534 --clear-groups \\
  /usr/lib/postgresql/17/bin/initdb --username=postgres --auth=trust --locale=en_US.UTF-8 /srv/postgres > /dev/null && \\
  printf "listen_addresses='127.0.0.1'\\nunix_socket_directories=''\\nmax_connections=400\\nfsync=off\\nsynchronous_commit=off\\nfull_page_writes=off\\n" >> /srv/postgres/postgresql.conf && \\
  printf '#!/bin/sh\\n/usr/lib/postgresql/17/bin/pg_ctl --pgdata=/srv/postgres --log=/tmp/postgres.log --wait start > /dev/null || exit 125\\nexport TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:5432/postgres\\nexec "$@"\\n' > /usr/local/bin/with-postgres && \\
  chmod 755 /usr/local/bin/with-postgres
COPY manifests/ ./
# The type check of apps/cms imports from these three templates (build-templates.ts).
RUN git init --quiet --template= && bun install --frozen-lockfile && \\
  for template in tedix marketing blank; do bun install --frozen-lockfile --cwd "apps/cms/templates/$template" || exit 1; done && \\
  rm -rf .git /root/.bun
# The compiler starts four checkers, 6 GB for one app. One needs under 3 GB,
# and Docker's virtual machine has 8 GB by default.
RUN set -e; for tsc in node_modules/.bun/@typescript+typescript-linux-*/node_modules/@typescript/*/lib/tsc; do \\
  mv "$tsc" "$tsc-native"; \\
  printf '#!/bin/sh\\nGOGC=30 exec "$(dirname "$0")/tsc-native" "$@" --singleThreaded\\n' > "$tsc"; \\
  chmod 755 "$tsc"; done
# For a tedi's own command: its user may add files next to the packages.
FROM checks AS command
RUN find . -name node_modules -prune -o -type d -exec chown ${CONTAINER_USER} {} +
`;

/** A program macOS started has a short PATH; Docker and its helpers install here. */
export const dockerEnv = (): NodeJS.ProcessEnv => ({
	...process.env,
	PATH: [
		process.env.PATH,
		"/usr/local/bin",
		"/opt/homebrew/bin",
		join(homedir(), ".docker/bin"),
		"/Applications/Docker.app/Contents/Resources/bin",
	]
		.filter(Boolean)
		.join(":"),
});

export function docker(
	args: string[],
	timeoutMs: number,
	input: string | Buffer = "",
): Promise<Exit> {
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn("docker", args, {
			stdio: "pipe",
			env: dockerEnv(),
		});
		let output = "";
		const collect = (chunk: Buffer) => {
			output = (output + chunk.toString("utf8")).slice(-4 * 1024 * 1024);
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		child.stdin.on("error", () => {});
		child.stdin.end(input);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		const done = (status: number | null) => {
			clearTimeout(timer);
			resolve({
				status: timedOut ? TIMED_OUT : status,
				output,
				ms: Date.now() - started,
				...(timedOut ? { stalled: true } : {}),
			});
		};
		child.on("error", (error) => {
			output += error.message;
			done(null);
		});
		child.on("close", done);
	});
}

export const lastLines = (output: string) =>
	output
		.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
		.replace(/[^\P{C}\n\t]/gu, "")
		.trim()
		.slice(-4000);

/** Reads commits of a repository the tedi cannot write. */
export const trustedGit =
	(repo: string) =>
	(...args: string[]) => {
		const result = spawnSync("git", ["--no-replace-objects", ...args], {
			cwd: repo,
			encoding: "utf8",
			env: detachedGitEnv(),
			timeout: 120_000,
			maxBuffer: 256 * 1024 * 1024,
		});
		if (result.status !== 0)
			throw new SandboxUnavailable(
				`Git could not read the change (${args[0]})`,
			);
		return result.stdout;
	};

export function sandboxFailure(what: string, result: Exit, timeoutMs: number) {
	if (result.stalled)
		return new SandboxUnavailable(
			`${what}: Docker timed out after ${(result.ms / 1000).toFixed(1)} s (limit ${timeoutMs / 1000} s)`,
			what,
			true,
		);
	return new SandboxUnavailable(
		`${what}: ${
			lastLines(result.output)
				.split("\n")
				.filter((line) => /error|denied|space/i.test(line))
				.pop() ?? "Docker gave no reason"
		}`,
		what,
	);
}

export async function mustDocker(
	what: string,
	args: string[],
	timeoutMs: number,
) {
	const result = await docker(args, timeoutMs);
	if (result.status !== 0) throw sandboxFailure(what, result, timeoutMs);
	return result.output.trim();
}

/**
 * Tries a broken sandbox twice more; most breaks are gone a moment later. A
 * Docker that gave no answer in time is left to the runner's next pass.
 */
export async function retrySandbox<T>(run: () => Promise<T>): Promise<T> {
	for (const pauseMs of [1_000, 5_000])
		try {
			return await run();
		} catch (error) {
			if (!(error instanceof SandboxUnavailable) || error.timedOut) throw error;
			console.error(`push: ${error.message}; trying the sandbox again.`);
			await Bun.sleep(pauseMs);
		}
	return run();
}

const dockerAnswers = async () => {
	const engine = await docker(
		["version", "--format", "{{.Server.Os}}"],
		15_000,
	);
	return engine.status === 0 && engine.output.trim() === "linux";
};

/**
 * Whether `docker run` ended because the sandbox broke, not the command in it.
 * Docker exits with 125 when it cannot run a container, and so do `timeout`
 * and with-postgres when they cannot start the command.
 */
export const sandboxBroke = async (exit: Exit) =>
	exit.stalled === true ||
	exit.status === null ||
	exit.status === 125 ||
	(exit.status !== 0 && !(await dockerAnswers()));

/** Fails without a usable Docker and removes what an interrupted run left behind. */
export async function requireDocker() {
	if (!(await dockerAnswers()))
		throw new SandboxUnavailable(
			"Docker is not installed or not running on this Mac, so there is no sandbox for this",
		);
	const old = [`--filter=label=${CONTAINER_LABEL}`, "--filter=until=3h"];
	await docker(["container", "prune", "--force", ...old], 60_000);
	await docker(["image", "prune", "--all", "--force", ...old], 60_000);
}

/** The image with the packages of one commit of origin/main; builds it if needed. */
export async function dependencyImage(input: {
	git: ReturnType<typeof trustedGit>;
	base: string;
	/** An empty folder of the runner's for the build. */
	stage: string;
	target: keyof typeof IMAGES;
}): Promise<string> {
	const { git, base, stage, target } = input;
	const context = join(stage, "image");
	for (const path of git("ls-tree", "-r", "-z", "--name-only", base).split(
		"\0",
	)) {
		if (
			!/^((apps\/[^/]+\/templates\/[^/]+\/)?(bun\.lock|patches\/.+|package\.json)|(apps|packages)\/[^/]+\/package\.json)$/.test(
				path,
			)
		)
			continue;
		const file = join(context, "manifests", path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, git("cat-file", "blob", `${base}:${path}`));
	}
	const bun = /^bun@(\d+\.\d+\.\d+)$/.exec(
		JSON.parse(git("cat-file", "blob", `${base}:package.json`)).packageManager,
	)?.[1];
	if (!bun)
		throw new SandboxUnavailable("origin/main names no exact Bun version");
	writeFileSync(join(context, "Dockerfile"), dockerfile(bun));
	const imageFile = join(stage, "image-id");
	const previous = await docker(
		["image", "inspect", "--format={{.Id}}", IMAGES[target]],
		30_000,
	);
	await mustDocker(
		"The dependencies of origin/main could not be installed for the sandbox",
		[
			"build",
			`--target=${target}`,
			`--tag=${IMAGES[target]}`,
			`--iidfile=${imageFile}`,
			context,
		],
		(target === "command" ? 25 : 15) * 60_000,
	);
	const image = readFileSync(imageFile, "utf8").trim();
	if (previous.status === 0 && previous.output.trim() !== image)
		await docker(["image", "rm", previous.output.trim()], 60_000);
	return image;
}

/**
 * Runs the pre-push checks for a tedi's commits without running anything the
 * tedi wrote on this Mac. assigned-publish.ts publishes only what passes here.
 *
 * Every check gets its own throwaway container: no network, no mounted
 * folders, no credentials, an unprivileged user, and a fresh copy of the
 * candidate. What one check writes or starts is gone before the next result
 * counts, and a result is only the exit status Docker reports.
 *
 * The macOS sandbox of the assigned checkout (packages/cli/src/attempt-sandbox.ts)
 * cannot do this. Lint, type checks and Vitest need Node.js and native modules,
 * and native code under a macOS sandbox can still read the environment of the
 * owner's other programs, where tokens live. A container runs in Docker's own
 * virtual machine and sees none of them.
 *
 * The checks judge the change, so the change may not edit the checks. A commit
 * that touches their scripts, manifests or configuration goes to review, and
 * therefore every check script in the container equals the one on origin/main.
 * Anything that cannot run here is a review too, never a pass.
 *
 * What this cannot prove: a test run, a build and the few lints that load the
 * change run its code, so that code can fake that one result. It reaches no
 * other check and nothing outside. The list of checks and the secret scan never
 * load the change; assigned-publish-policy.json decides which paths need a
 * reviewer whatever the checks say.
 */
import { spawn, spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { pushesToCanonicalRepo } from "../ci/push-range-selection.mjs";
import { detachedGitEnv } from "../oss/git-env";
import { configuredPrivateRulesPath } from "../oss/private-rules-path";
import { gateFailureKind } from "./push-gate-failure";
import { TIMED_OUT } from "./push-timeout";

/** Paths that decide what a check does. The change may not edit its own judge. */
const CHECK_INPUT =
	/(^|\/)(scripts|patches|node_modules)\/|(^|\/)(package\.json|bun\.lockb?|bunfig\.toml|tsconfig[^/]*\.json|(vite|vitest)[^/]*\.[cm]?[jt]s|[^/]+\.config\.[^/]+)$|(^|\/)\.(?!changeset\/[^/]+\.md$)/i;

const SCAN = "OSS secret and customer-identity scan";
const WORK = "/work";
const USER = "65534:65534";
const LABEL = "dev.tedix.assigned-checks";
const DEPENDENCIES = "tedix-assigned-checks:dependencies";
const CHECK_TIMEOUT_MS = 6 * 60_000;
const CONCURRENCY = 3;

// Built from origin/main's manifests and lockfile alone, with the network on,
// before any of the candidate's bytes are in reach.
const dockerfile = (bun: string) => `FROM docker.io/oven/bun:${bun}-slim AS bun
FROM node:24-trixie-slim@sha256:8ec5d7557396cfe32d21c3f9c13072355ceab22b584578ca4bb28af31120cffe
RUN printf 'Acquire::Retries "5";\\nAcquire::http::Pipeline-Depth "0";\\n' > /etc/apt/apt.conf.d/90retries && apt-get update && apt-get install -y --no-install-recommends ca-certificates git locales postgresql-17 procps python3 ripgrep unzip zip && rm -rf /var/lib/apt/lists/*
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx && git config --system safe.directory '*' && git config --system init.defaultBranch main
WORKDIR ${WORK}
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
`;

// Runs as the container's root and starts only Git and coreutils. The check
// scripts, dependencies and Git data stay root's; a check's user owns the rest.
const PREPARE = `set -eu
cp -r /input ${WORK}/.git
cd ${WORK}
git config core.bare false
git config core.hooksPath .githooks
git update-ref refs/remotes/origin/main "$1"
git checkout --quiet --force --detach "$2"
git ls-files -z apps packages | xargs -0 chown -h ${USER}
find apps packages -path '*/node_modules/*' -prune -o -type d -print0 | xargs -0 chown ${USER}
`;

// The scanner and everything it imports come from a checkout of origin/main.
const SCAN_COMMAND = `set -eu
git clone --quiet --shared --no-checkout ${WORK} /tmp/candidate
git -C /tmp/candidate update-ref refs/remotes/origin/main "$1"
mkdir -p /tmp/base/node_modules
cd /tmp/base
git -C ${WORK} archive "$1" package.json scripts packages/api-contract | tar -x
ln -s ${WORK}/node_modules/* node_modules/
rm node_modules/@tedix
cp -R ${WORK}/node_modules/@tedix node_modules/@tedix
exec bun scripts/dev/assigned-private-scan.ts /tmp/candidate "$1" "$2"
`;

export type AssignedCheck = {
	name: string;
	outcome: "passed" | "failed" | "review";
	ms: number;
	/** The end of the check's output. Written by the candidate's code: only show it. */
	output?: string;
};
export type AssignedChecksResult = {
	/** Only "passed" may ever publish; "failed" is the change's own fault. */
	outcome: "passed" | "failed" | "review";
	reason?: string;
	checks: AssignedCheck[];
	/** Until the first check could start; includes the one-time image build. */
	prepareMs: number;
	ms: number;
};
type Planned = { name: string; cwd: string; cmd: string[] };
type Exit = { status: number | null; output: string; ms: number };

/** A reason to hand the change to a reviewer instead of judging it here. */
class NeedsReview extends Error {}

function docker(args: string[], timeoutMs: number, input = ""): Promise<Exit> {
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn("docker", args, { stdio: "pipe" });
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
			});
		};
		child.on("error", (error) => {
			output += error.message;
			done(null);
		});
		child.on("close", done);
	});
}

const lastLines = (output: string) =>
	output
		.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
		.replace(/[^\P{C}\n\t]/gu, "")
		.trim()
		.slice(-4000);

/** `process.exit(0)` in one test file ends Bun's run before the others report. */
const stoppedEarly = (output: string) =>
	(output.match(/^bun test v\d/gm)?.length ?? 0) >
	(output.match(/^Ran \d+ tests? across \d+ files?\./gm)?.length ?? 0);

/** Run one at a time: each run fills most of Docker's memory. */
export async function assignedChecks(input: {
	/** A repository of the runner that holds both commits; never the tedi's. */
	repo: string;
	base: string;
	head: string;
	remoteUrl: string;
	checkTimeoutMs?: number;
}): Promise<AssignedChecksResult> {
	const { repo, base, head, remoteUrl } = input;
	const checkTimeoutMs = input.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
	const started = Date.now();
	const checks: AssignedCheck[] = [];
	const run = crypto.randomUUID();
	const images: string[] = [];
	const stage = mkdtempSync(join(tmpdir(), "tedix-assigned-checks-"));
	let prepareMs = 0;
	const finish = (
		outcome: AssignedChecksResult["outcome"],
		reason?: string,
	): AssignedChecksResult => ({
		outcome,
		...(reason ? { reason } : {}),
		checks,
		prepareMs: prepareMs || Date.now() - started,
		ms: Date.now() - started,
	});
	const git = (...args: string[]) => {
		const result = spawnSync("git", ["--no-replace-objects", ...args], {
			cwd: repo,
			encoding: "utf8",
			env: detachedGitEnv(),
			timeout: 120_000,
			maxBuffer: 256 * 1024 * 1024,
		});
		if (result.status !== 0)
			throw new NeedsReview(`Git could not read the change (${args[0]})`);
		return result.stdout;
	};
	const must = async (what: string, args: string[], timeoutMs: number) => {
		const result = await docker(args, timeoutMs);
		if (result.status !== 0)
			throw new NeedsReview(
				`${what}: ${
					lastLines(result.output)
						.split("\n")
						.filter((line) => /error|denied|space/i.test(line))
						.pop() ?? "Docker gave no reason"
				}`,
			);
		return result.output.trim();
	};
	/** One throwaway container with the given image; the only place checks run. */
	const contained = async (
		image: string,
		cwd: string,
		cmd: string[],
		mounts: string[] = [],
	) => {
		const name = `tedix-check-${crypto.randomUUID()}`;
		try {
			return await docker(
				[
					"run",
					"--rm",
					"--init",
					"--pull=never",
					`--name=${name}`,
					`--label=${LABEL}=${run}`,
					"--network=none",
					"--cap-drop=ALL",
					"--security-opt=no-new-privileges",
					`--user=${USER}`,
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
					...mounts,
					`--workdir=${cwd}`,
					"--entrypoint=timeout",
					image,
					"--kill-after=5",
					String(Math.ceil(checkTimeoutMs / 1000)),
					...cmd,
				],
				checkTimeoutMs + 30_000,
			);
		} finally {
			// Killing the client does not stop its container.
			await docker(["rm", "--force", name], 30_000);
		}
	};

	try {
		if (![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha)))
			throw new NeedsReview("The exact base and candidate commits are unknown");
		const count = Number(git("rev-list", "--count", `${base}..${head}`));
		if (
			!(count > 0) ||
			git("rev-list", "--min-parents=2", `${base}..${head}`) !== "" ||
			git("merge-base", base, head).trim() !== base
		)
			throw new NeedsReview("The commits are not a straight line on the base");
		const raw = git(
			"diff-tree",
			"--raw",
			"-r",
			"-z",
			"--no-renames",
			"--no-ext-diff",
			base,
			head,
		).split("\0");
		const changed = new Map<string, string | undefined>();
		for (let index = 0; index + 1 < raw.length; index += 2) {
			const [, mode, , , status] = raw[index]!.split(" ");
			const path = raw[index + 1]!;
			changed.set(path, status);
			if (mode === "120000" || mode === "160000")
				throw new NeedsReview(`A link instead of a file: ${path}`);
			if (CHECK_INPUT.test(path))
				throw new NeedsReview(`The change edits what the checks run: ${path}`);
		}

		const engine = await docker(
			["version", "--format", "{{.Server.Os}}"],
			15_000,
		);
		if (engine.status !== 0 || engine.output.trim() !== "linux")
			throw new NeedsReview(
				"Docker is not installed or not running on this Mac, so the checks have no sandbox",
			);
		// What an interrupted earlier run left behind.
		const old = [`--filter=label=${LABEL}`, "--filter=until=3h"];
		await docker(["container", "prune", "--force", ...old], 60_000);
		await docker(["image", "prune", "--all", "--force", ...old], 60_000);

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
			const target = join(context, "manifests", path);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, git("cat-file", "blob", `${base}:${path}`));
		}
		const bun = /^bun@(\d+\.\d+\.\d+)$/.exec(
			JSON.parse(git("cat-file", "blob", `${base}:package.json`))
				.packageManager,
		)?.[1];
		if (!bun) throw new NeedsReview("origin/main names no exact Bun version");
		writeFileSync(join(context, "Dockerfile"), dockerfile(bun));
		const imageFile = join(stage, "image-id");
		const previous = await docker(
			["image", "inspect", "--format={{.Id}}", DEPENDENCIES],
			30_000,
		);
		await must(
			"The dependencies of origin/main could not be installed for the sandbox",
			["build", `--tag=${DEPENDENCIES}`, `--iidfile=${imageFile}`, context],
			15 * 60_000,
		);
		const dependencies = readFileSync(imageFile, "utf8").trim();
		if (previous.status === 0 && previous.output.trim() !== dependencies)
			await docker(["image", "rm", previous.output.trim()], 60_000);

		// Only this history: no remotes, hooks, settings or other lanes' commits.
		const objects = join(stage, "input");
		git("init", "--quiet", "--bare", "--template=", objects);
		git(
			"-C",
			objects,
			"fetch",
			"--quiet",
			"--no-tags",
			`--depth=${count + 1}`,
			pathToFileURL(repo).href,
			`${head}:refs/heads/candidate`,
		);
		/** An image with one commit of this history checked out. */
		const checkedOut = async (commit: string) => {
			const name = `tedix-check-${crypto.randomUUID()}`;
			try {
				await must(
					"The change could not be unpacked in the sandbox",
					[
						"run",
						"--pull=never",
						`--name=${name}`,
						`--label=${LABEL}=${run}`,
						"--network=none",
						"--cap-drop=ALL",
						"--cap-add=CHOWN",
						"--security-opt=no-new-privileges",
						`--mount=type=bind,source=${objects},target=/input,readonly`,
						"--entrypoint=/bin/sh",
						dependencies,
						"-c",
						PREPARE,
						"prepare",
						base,
						commit,
					],
					120_000,
				);
				const image = await must(
					"The sandbox image could not be saved",
					["commit", `--change=LABEL ${LABEL}=${run}`, name],
					120_000,
				);
				images.push(image);
				return image;
			} finally {
				await docker(["rm", "--force", name], 30_000);
			}
		};
		const candidate = await checkedOut(head);

		const planned = await contained(candidate, WORK, [
			"bun",
			"scripts/ci/preflight-gates.mjs",
			"--plan",
			"--remote-url",
			remoteUrl,
			"--base",
			base,
			"--head",
			head,
		]);
		if (planned.status !== 0)
			throw new NeedsReview(
				`The checks could not be selected: ${lastLines(planned.output).slice(-600)}`,
			);
		const plan = JSON.parse(planned.output) as Planned[];
		if (!plan.some(({ name }) => name === SCAN) || plan.length < 2)
			throw new NeedsReview("The list of checks is incomplete");
		prepareMs = Date.now() - started;

		let original: Promise<string> | undefined;
		const judge = async ({ name, cwd, cmd }: Planned) => {
			const record = (
				outcome: AssignedCheck["outcome"],
				ms: number,
				output?: string,
			) => {
				checks.push({ name, outcome, ms, ...(output ? { output } : {}) });
			};
			if (name === SCAN) {
				// The one check that knows customer names. It runs origin/main's
				// scanner only, and reads the candidate as data.
				const rules = pushesToCanonicalRepo(remoteUrl)
					? configuredPrivateRulesPath()
					: undefined;
				if (pushesToCanonicalRepo(remoteUrl) && !rules)
					return record(
						"review",
						0,
						"The private scan rules are not on this Mac",
					);
				if (rules) copyFileSync(rules, join(stage, "rules.json"));
				const result = await contained(
					candidate,
					"/tmp",
					["/bin/sh", "-c", SCAN_COMMAND, "scan", base, head],
					rules
						? [
								`--mount=type=bind,source=${join(stage, "rules.json")},target=/rules.json,readonly`,
								"--env=TEDIX_PRIVATE_SCAN_RULES=/rules.json",
							]
						: [],
				);
				return record(
					result.status === 0
						? "passed"
						: result.status === 3
							? "failed"
							: "review",
					result.ms,
					result.status === 0 ? undefined : lastLines(result.output),
				);
			}
			const result = await contained(candidate, cwd, ["with-postgres", ...cmd]);
			const output = lastLines(result.output);
			if (result.status === 0)
				return stoppedEarly(result.output)
					? record("review", result.ms, `The tests stopped early.\n${output}`)
					: record("passed", result.ms);
			const kind = (exit: Exit) =>
				gateFailureKind({
					output: exit.output,
					spawnFailed:
						exit.status === null ||
						exit.status === TIMED_OUT ||
						exit.status >= 125,
				});
			if (kind(result) === "infrastructure")
				return record("review", result.ms, output);
			// The change is to blame only if origin/main passes the same check here.
			const folder = cmd.includes("--cwd")
				? posix.resolve(cwd, cmd[cmd.indexOf("--cwd") + 1]!)
				: cwd;
			const status = (arg: string) =>
				changed.get(posix.relative(WORK, posix.resolve(folder, arg)));
			const same = cmd.filter((arg) => status(arg) !== "A");
			if (same.length < cmd.length && !same.some(status))
				return record("failed", result.ms, output);
			original ??= checkedOut(base);
			const before = await contained(await original, cwd, [
				"with-postgres",
				...same,
			]);
			record(
				before.status === 0 ? "failed" : "review",
				result.ms + before.ms,
				before.status === 0
					? output
					: `origin/main does not pass this check in the sandbox either.\n${output}`,
			);
		};
		const work = async (queue: Planned[]) => {
			for (let next = queue.shift(); next; next = queue.shift())
				await judge(next).catch((error: unknown) =>
					checks.push({
						name: next!.name,
						outcome: "review",
						ms: 0,
						output: error instanceof Error ? error.message : String(error),
					}),
				);
		};
		// Type checks take the most memory, so only one runs at a time.
		const typeChecks = plan.filter(({ name }) => name.startsWith("type-check"));
		const others = plan.filter((check) => !typeChecks.includes(check));
		await Promise.all([
			work(typeChecks),
			...Array.from({ length: CONCURRENCY - 1 }, () => work(others)),
		]);
		const worst = (["failed", "review"] as const).find((outcome) =>
			checks.some((check) => check.outcome === outcome),
		);
		if (!worst && checks.length === plan.length) return finish("passed");
		const names = checks
			.filter((check) => check.outcome === worst)
			.map((check) => check.name)
			.join(", ");
		return worst === "failed"
			? finish("failed", `The change fails: ${names}`)
			: finish("review", `Could not be checked in the sandbox: ${names}`);
	} catch (error) {
		return finish(
			"review",
			error instanceof NeedsReview
				? error.message
				: `The checks stopped: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		for (const image of images)
			await docker(["image", "rm", "--force", image], 60_000);
		rmSync(stage, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const [repo, base, head, remoteUrl] = process.argv.slice(2);
	if (!repo || !base || !head || !remoteUrl)
		throw new Error(
			"Usage: bun scripts/dev/assigned-checks.ts <repository> <base> <head> <remote url>",
		);
	const result = await assignedChecks({ repo, base, head, remoteUrl });
	console.log(JSON.stringify(result, null, "\t"));
	process.exitCode = result.outcome === "passed" ? 0 : 1;
}

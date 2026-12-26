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
 * A check that cannot judge the change is a review too, never a pass. A sandbox
 * that breaks says nothing about the change: it is tried again, and then the
 * commit waits for the runner's next pass.
 *
 * What this cannot prove: a test run, a build and the few lints that load the
 * change run its code, so that code can fake that one result. It reaches no
 * other check and nothing outside. The list of checks and the secret scan never
 * load the change; assigned-publish-policy.json decides which paths need a
 * reviewer whatever the checks say.
 */
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { pushesToCanonicalRepo } from "../ci/push-range-selection.mjs";
import { configuredPrivateRulesPath } from "../oss/private-rules-path";
import {
	CONTAINER_LABEL,
	CONTAINER_LIMITS,
	CONTAINER_USER,
	CONTAINER_WORK,
	dependencyImage,
	docker,
	type Exit,
	lastLines,
	mustDocker,
	requireDocker,
	retrySandbox,
	sandboxBroke,
	sandboxFailure,
	SandboxUnavailable,
	trustedGit,
} from "./assigned-container";
import { gateFailureKind } from "./push-gate-failure";
import { TIMED_OUT } from "./push-timeout";

/** Paths that decide what a check does. The change may not edit its own judge. */
const CHECK_INPUT =
	/(^|\/)(scripts|patches|node_modules)\/|(^|\/)(package\.json|bun\.lockb?|bunfig\.toml|tsconfig[^/]*\.json|(vite|vitest)[^/]*\.[cm]?[jt]s|[^/]+\.config\.[^/]+)$|(^|\/)\.(?!changeset\/[^/]+\.md$)/i;

const SCAN = "OSS secret and customer-identity scan";
const WORK = CONTAINER_WORK;
const USER = CONTAINER_USER;
const LABEL = CONTAINER_LABEL;
const CHECK_TIMEOUT_MS = 6 * 60_000;
const CONCURRENCY = 3;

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
	outcome: "passed" | "failed" | "review" | "unavailable";
	ms: number;
	/** The end of the check's output. Written by the candidate's code: only show it. */
	output?: string;
};
export type AssignedChecksResult = {
	/**
	 * Only "passed" may ever publish; "failed" is the change's own fault.
	 * "unavailable" is no verdict: the sandbox broke, so try again later.
	 */
	outcome: "passed" | "failed" | "review" | "unavailable";
	reason?: string;
	checks: AssignedCheck[];
	/** Until the first check could start; includes the one-time image build. */
	prepareMs: number;
	ms: number;
};
type Planned = { name: string; cwd: string; cmd: string[] };

/** A reason to hand the change to a reviewer instead of judging it here. */
class NeedsReview extends Error {}

/** The sandbox worked, but Git could not check the commit out in it. */
class CannotUnpack extends SandboxUnavailable {}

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
	const git = trustedGit(repo);
	/** One throwaway container with the given image; the only place checks run. */
	const containedOnce = async (
		image: string,
		cwd: string,
		cmd: string[],
		mounts: string[] = [],
	) => {
		const name = `tedix-check-${crypto.randomUUID()}`;
		const limit = checkTimeoutMs + 30_000;
		try {
			const result = await docker(
				[
					"run",
					"--rm",
					"--init",
					"--pull=never",
					`--name=${name}`,
					`--label=${LABEL}=${run}`,
					...CONTAINER_LIMITS,
					...mounts,
					`--workdir=${cwd}`,
					"--entrypoint=timeout",
					image,
					"--kill-after=5",
					String(Math.ceil(checkTimeoutMs / 1000)),
					...cmd,
				],
				limit,
			);
			if (await sandboxBroke(result))
				throw sandboxFailure(
					"The sandbox broke during the checks",
					result,
					limit,
				);
			return result;
		} finally {
			// Killing the client does not stop its container.
			await docker(["rm", "--force", name], 30_000);
		}
	};
	const contained = (...args: Parameters<typeof containedOnce>) =>
		retrySandbox(() => containedOnce(...args));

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

		await retrySandbox(requireDocker);
		const dependencies = await retrySandbox(() =>
			dependencyImage({ git, base, stage, target: "checks" }),
		);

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
		const checkedOutOnce = async (commit: string) => {
			const name = `tedix-check-${crypto.randomUUID()}`;
			try {
				const unpacked = await docker(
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
				if (unpacked.status !== 0) {
					const failure = sandboxFailure(
						"The change could not be unpacked in the sandbox",
						unpacked,
						120_000,
					);
					throw (await sandboxBroke(unpacked))
						? failure
						: new CannotUnpack(failure.message, failure.summary);
				}
				const image = await mustDocker(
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
		const checkedOut = (commit: string) =>
			retrySandbox(() => checkedOutOnce(commit));
		const candidate = await checkedOut(head).catch(async (error: unknown) => {
			if (!(error instanceof CannotUnpack)) throw error;
			// The change is to blame only if origin/main can be unpacked here.
			await checkedOut(base);
			throw new NeedsReview(error.message);
		});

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
		let plan: Planned[] = [];
		try {
			plan = JSON.parse(planned.output);
		} catch {
			// The empty list below says it.
		}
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
						outcome: "unavailable",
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
		const worst = (["failed", "review", "unavailable"] as const).find(
			(outcome) => checks.some((check) => check.outcome === outcome),
		);
		if (!worst && checks.length === plan.length) return finish("passed");
		const names = checks
			.filter((check) => check.outcome === worst)
			.map((check) => check.name)
			.join(", ");
		if (worst === "failed")
			return finish("failed", `The change fails: ${names}`);
		return worst === "unavailable"
			? finish("unavailable", "The sandbox broke during the checks")
			: finish("review", `Could not be checked in the sandbox: ${names}`);
	} catch (error) {
		if (error instanceof NeedsReview) return finish("review", error.message);
		const message = error instanceof Error ? error.message : String(error);
		console.error(`push: ${message}`);
		return finish(
			"unavailable",
			error instanceof SandboxUnavailable
				? error.summary
				: "The checks stopped before they could judge the change",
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

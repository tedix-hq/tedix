// Hosted test runs that never gate a deploy: affected tests after a commit is
// live, and the full suite nightly. On a post-deploy dispatch `plan` reads the
// deployed commit from the service health endpoints, tests each live commit
// once, and selects the jobs. A post-deploy dispatch's client payload
// ({sha, surfaces}) is trusted release evidence for releases no public health
// endpoint reports, such as a Worker-only ship. It never touches the push gate
// (`full-suite-hourly.yml`), its aggregate, or Ship.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	ciFailureLine,
	laneSelection,
	suiteSelection,
} from "./full-suite-hourly.mjs";

export const HOSTED_WORKFLOW = "hosted-suite.yml";
export const DEPLOYED_TITLE = "Post-deploy tests @ ";
export const WATCH_TITLE =
	"Post-deploy watch (tests skip if live commit unchanged, unknown, or no tests affected)";
export const NIGHTLY_CRON = "17 2 * * *";
export const STATUS_CONTEXT = "Hosted suite / post-deploy";
const SHA = /^[0-9a-f]{40}$/;

export function gitIsAncestor(ancestor, descendant) {
	try {
		execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
			stdio: "ignore",
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Ship deploys only the services a commit changes, so each health endpoint
 * reports the commit of its own last deploy. The deployed commit is the one
 * every other report is an ancestor of; anything else (a rollback, a commit
 * off main) has no single deployed commit and returns null.
 */
export function deployedSha(reported, isAncestor = gitIsAncestor) {
	const shas = [...new Set(reported)];
	if (!shas.length || shas.some((sha) => !SHA.test(sha))) return null;
	return (
		shas.find((candidate) =>
			shas.every((sha) => sha === candidate || isAncestor(sha, candidate)),
		) ?? null
	);
}

/**
 * The deployment owner's post-deploy dispatch certifies a release: the exact
 * commit it shipped and the surfaces that commit is live on. Only a sender
 * with repository access can dispatch, so a sha+surface pair is trusted proof
 * for Worker-only releases whose services expose no public `/health`. A sha
 * without a surface scope, or a non-success conclusion, attests nothing.
 */
export function releaseEvidence(payload) {
	if (!payload || typeof payload !== "object") return null;
	if (
		["conclusion", "status"].some(
			(key) => typeof payload[key] === "string" && payload[key] !== "success",
		)
	)
		return null;
	const sha = typeof payload.sha === "string" ? payload.sha : null;
	const surfaces = [
		...(typeof payload.surface === "string" ? [payload.surface] : []),
		...(Array.isArray(payload.surfaces) ? payload.surfaces : []),
	]
		.map((surface) => (typeof surface === "string" ? surface.trim() : ""))
		.filter(Boolean);
	return SHA.test(sha ?? "") && surfaces.length ? { sha, surfaces } : null;
}

/**
 * A certified release sha joins the deployment view: it can prove a live
 * commit the health URLs cannot see, but never suppresses the health-proven
 * one when its report diverges from them.
 */
export function liveSha(health, evidenceSha, isAncestor = gitIsAncestor) {
	return (
		(evidenceSha && deployedSha([...health, evidenceSha], isAncestor)) ||
		deployedSha(health, isAncestor)
	);
}

function parseJson(raw) {
	try {
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
}

export async function readHealthShas(
	urls,
	{
		fetcher = fetch,
		attempts = 3,
		sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
	} = {},
) {
	const shas = [];
	for (const url of urls) {
		let sha;
		for (let attempt = 1; ; attempt++) {
			try {
				const response = await fetcher(url, {
					headers: { Accept: "application/json" },
					signal: AbortSignal.timeout(10_000),
				});
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				sha = (await response.json()).deployedSha;
				if (typeof sha !== "string" || !SHA.test(sha))
					throw new Error("no deployedSha");
				break;
			} catch (error) {
				if (attempt >= attempts)
					throw new Error(`${url} health unreadable: ${error.message}`);
				await sleep(2_000 * attempt);
			}
		}
		shas.push(sha);
	}
	return shas;
}

export function deployedRunSha(run) {
	const title = run.display_title ?? "";
	const prefix = [
		DEPLOYED_TITLE,
		"Post-deploy tests (skip if none affected) @ ",
	].find((value) => title.startsWith(value));
	if (!prefix) return null;
	const sha = title.slice(prefix.length).trim();
	return SHA.test(sha) ? sha : null;
}

/** The commit a run tested: from its title, or from a watch run's aggregate job. */
export function testedSha(run, jobs = []) {
	const titled = (run.display_title ?? "").match(/ @ ([0-9a-f]{40})$/)?.[1];
	return titled ?? aggregateSha(jobs);
}

function aggregateSha(jobs) {
	for (const job of jobs) {
		const named = /^Hosted suite @ ([0-9a-f]{40})$/.exec(job.name ?? "")?.[1];
		if (named) return named;
	}
	return null;
}

// A title or aggregate alone does not prove a test ran. Preserve plan/setup
// failures as incidents, but never use a no-test success to clear a red run.
export function ranTests(jobs) {
	return jobs.some((job) =>
		(job.steps ?? []).some(
			(step) =>
				(step.name === "Test suite" ||
					step.name === "Local onboarding smoke" ||
					step.name === "Run bun run test:scripts") &&
				["success", "failure", "timed_out"].includes(step.conclusion),
		),
	);
}

export function testedPostDeploySha(run, jobs) {
	const watch = run.display_title === WATCH_TITLE;
	if (!watch && !deployedRunSha(run)) return null;
	return ranTests(jobs) ? testedSha(run, jobs) : null;
}

async function github(path, options = {}) {
	const { method = "GET" } = options;
	// GitHub returns transient 5xx under load; a read is safe to repeat.
	for (let attempt = 1; ; attempt++) {
		try {
			return await githubOnce(path, options);
		} catch (error) {
			if (method !== "GET" || attempt >= 4 || !(error.status >= 500))
				throw error;
			await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
		}
	}
}

async function githubOnce(
	path,
	{ method = "GET", body, env = process.env } = {},
) {
	const response = await fetch(
		`${env.GITHUB_API_URL || "https://api.github.com"}${path}`,
		{
			method,
			headers: {
				Authorization: `Bearer ${env.GITHUB_TOKEN}`,
				Accept: "application/vnd.github+json",
				...(body ? { "Content-Type": "application/json" } : {}),
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		},
	);
	if (!response.ok)
		throw Object.assign(
			new Error(`GitHub ${method} ${path} failed (${response.status})`),
			{ status: response.status },
		);
	return response.status === 204 ? null : response.json();
}

/**
 * The newest commit whose post-deploy run passed and that `sha` descends from.
 * Diffing from there, not from the previous deploy, re-tests a failed range
 * until a run covering it passes.
 */
export async function greenBase(
	runs,
	sha,
	{ runId, isAncestor = gitIsAncestor, testedOf = deployedRunSha } = {},
) {
	for (const run of runs) {
		if (String(run.id) === String(runId)) continue;
		if (run.status !== "completed" || run.conclusion !== "success") continue;
		const tested = await testedOf(run);
		if (tested && tested !== sha && isAncestor(tested, sha)) return tested;
	}
	return null;
}

/** The live commit a watch run should test, or null when there is nothing new. */
async function watchedSha(env, live) {
	let view;
	try {
		view = await live();
	} catch (error) {
		// A health outage is the deploy smoke check's incident, not this one's.
		console.log(`::warning::${error.message}; nothing to test`);
		return null;
	}
	const { sha, reports } = view;
	if (!sha || !gitIsAncestor(sha, "origin/main")) {
		console.log(
			`::notice::Reports ${reports.join(", ")} share no deployed commit on main; nothing to test`,
		);
		return null;
	}
	const statuses = await github(
		`/repos/${env.GITHUB_REPOSITORY}/commits/${sha}/statuses?per_page=100`,
	);
	if (statuses.some((status) => status.context === STATUS_CONTEXT)) {
		console.log(`Live ${sha} already has a post-deploy run`);
		return null;
	}
	return sha;
}

export async function plan(env = process.env) {
	const nightly =
		env.EVENT_NAME === "schedule" && env.SCHEDULE === NIGHTLY_CRON;
	const watching = env.EVENT_NAME === "repository_dispatch";
	const full = nightly || env.INPUT_FULL === "true";
	const urls = env.HEALTH_URLS.split(/\s+/).filter(Boolean);
	const evidence = releaseEvidence(parseJson(env.CLIENT_PAYLOAD));
	// One deployment view shared by the watch selection and the liveness
	// check: health reports plus certified release evidence.
	let view;
	const live = async () => {
		if (view) return view;
		const health = await readHealthShas(urls);
		return (view = {
			sha: liveSha(health, evidence?.sha),
			reports: evidence ? [...health, evidence.sha] : health,
		});
	};
	// A commit deployed after this run started is newer than its checkout.
	execFileSync("git", [
		"fetch",
		"--quiet",
		"--no-tags",
		"origin",
		"+refs/heads/main:refs/remotes/origin/main",
	]);
	const sha =
		(watching
			? await watchedSha(env, live)
			: full && !env.INPUT_SHA
				? env.GITHUB_SHA
				: env.INPUT_SHA) ?? "";
	if (watching && !sha) {
		appendFileSync(env.GITHUB_OUTPUT, "run=false\nsha=\nlane=deployed\n");
		return;
	}
	if (!SHA.test(sha))
		throw new Error(`An exact 40-character commit is required, got "${sha}"`);
	if (!gitIsAncestor(sha, "origin/main"))
		throw new Error(`${sha} is not on main`);
	let files = null;
	let note = "full suite";
	if (!full) {
		const { reports, sha: deployed } = await live();
		if (!deployed || (deployed !== sha && !gitIsAncestor(sha, deployed)))
			throw new Error(`${sha} is not live: reports ${reports.join(", ")}`);
		const runs = [];
		for (let page = 1; page <= 3; page++) {
			const result = await github(
				`/repos/${env.GITHUB_REPOSITORY}/actions/workflows/${HOSTED_WORKFLOW}/runs?status=success&per_page=100&page=${page}`,
			);
			runs.push(...result.workflow_runs);
			if (result.workflow_runs.length < 100) break;
		}
		const base = await greenBase(runs, sha, {
			runId: env.GITHUB_RUN_ID,
			testedOf: async (run) => {
				if (run.display_title !== WATCH_TITLE && !deployedRunSha(run))
					return null;
				const jobs = [];
				for (let page = 1; ; page++) {
					const result = await github(
						`/repos/${env.GITHUB_REPOSITORY}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
					);
					jobs.push(...result.jobs);
					if (result.jobs.length < 100) break;
				}
				return testedPostDeploySha(run, jobs);
			},
		});
		if (base) {
			files = execFileSync(
				"git",
				["diff", "--name-only", "--no-renames", "-z", base, sha, "--"],
				{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
			)
				.split("\0")
				.filter(Boolean);
			note = `affected by ${base}..${sha} (live ${deployed}${evidence?.sha === deployed ? `, released ${evidence.surfaces.join(", ")}` : ""})`;
		} else note = `full suite: no passing post-deploy run before ${sha}`;
		await github(`/repos/${env.GITHUB_REPOSITORY}/statuses/${sha}`, {
			method: "POST",
			body: {
				state: "pending",
				context: STATUS_CONTEXT,
				description: "Post-deploy tests running",
				target_url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
			},
		});
	}
	// The selection reads manifests and scripts at the tested commit.
	execFileSync("git", ["checkout", "--quiet", "--detach", sha]);
	const selected = laneSelection(
		suiteSelection(".", { eventName: "push", files }),
		"full",
	);
	// Main CI checks policy before Ship. A deployed run exercises behavior;
	// nightly and manual full runs still sweep policy across main.
	const checks = full
		? selected.checks
		: selected.checks.filter((check) => check !== "policy");
	appendFileSync(
		env.GITHUB_OUTPUT,
		`run=true\nlane=${full ? "full" : "deployed"}\nsha=${sha}\nmatrix=${JSON.stringify(selected.matrix)}\nworkspace=${selected.matrix.include.length > 0}\nrepository=${checks.length > 0}\nchecks=${JSON.stringify(checks)}\n`,
	);
	appendFileSync(
		env.GITHUB_STEP_SUMMARY,
		`${sha}: ${note}; ${selected.matrix.include.length} workspace shards; checks=${checks.join(",") || "none"}; scope=${selected.scope}\n`,
	);
}

/** Job conclusions from this attempt, separate from whether a run can clear an incident. */
export function postDeployResult({ projectId, repository, run, jobs }) {
	if (!deployedRunSha(run) && run.display_title !== WATCH_TITLE) return null;
	// Only the aggregate names the commit selected by plan. A requested SHA
	// in the title is not proof planning succeeded.
	const sha = aggregateSha(jobs);
	if (!sha) return null;
	const evidenceUrl = `${run.html_url}/attempts/${run.run_attempt}`;
	return {
		projectId,
		repository,
		branch: "main",
		sha,
		kind: "ci_result",
		surface: "post-deploy",
		occurredAt: run.updated_at,
		evidenceUrl,
		summary: [
			`${repository} post-deploy at ${sha}: ${run.conclusion}`,
			evidenceUrl,
			...jobs.map((job) => `${job.name}: ${job.conclusion ?? "unknown"}`),
		].join("\n"),
	};
}

/** A completed hosted run as a repository observer CI event. */
export function hostedObservation({
	projectId,
	repository,
	run,
	jobs,
	message,
}) {
	if (
		run.path !== `.github/workflows/${HOSTED_WORKFLOW}` ||
		run.head_branch !== "main" ||
		run.head_repository?.full_name !== repository ||
		!["failure", "success"].includes(run.conclusion)
	)
		throw new Error("Not a completed main hosted-suite run");
	// A successful run is not evidence of recovery unless a test step ran.
	// Preserve failures even when planning or setup failed before tests started.
	const named = testedSha(run, jobs);
	if (run.conclusion === "success" && (!named || !ranTests(jobs))) return null;
	const tested = named ?? run.head_sha;
	if (!SHA.test(tested ?? ""))
		throw new Error("An exact tested commit is required");
	const deployed =
		deployedRunSha(run) !== null || run.display_title === WATCH_TITLE;
	const failed = jobs.filter((job) =>
		["failure", "timed_out", "action_required"].includes(job.conclusion),
	);
	if (run.conclusion === "failure" && !failed.length)
		throw new Error("Failed run has no failing jobs");
	return {
		projectId,
		repository,
		branch: "main",
		sha: tested,
		occurredAt: run.updated_at,
		kind: run.conclusion === "success" ? "ci_green" : "ci_red",
		// Separate surfaces: a nightly pass must not settle a post-deploy
		// failure, and neither touches the push gate's incidents.
		surface: deployed ? "post-deploy" : "hosted-full",
		paths: [],
		commands: deployed
			? "Affected workspaces since the last passing post-deploy run: bun run test:run + type-check"
			: "Every workspace: bun run test:run + bun run type-check",
		summary:
			`${run.display_title}${named ? "" : " (failed before choosing a commit)"} at ${tested} ${run.conclusion === "success" ? "passed" : "failed"}\n${failed.map(ciFailureLine).join("\n")}\n${message ?? ""}`.slice(
				0,
				24000,
			),
		evidenceUrl: run.html_url,
	};
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const command = process.argv[2];
	if (command === "plan") await plan();
	else throw new Error(`Unknown command: ${command}`);
}

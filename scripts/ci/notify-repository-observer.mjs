#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ciObservation, githubRequest } from "./full-suite-hourly.mjs";
import {
	HOSTED_WORKFLOW,
	hostedObservation,
	postDeployResult,
	testedSha,
} from "./hosted-suite.mjs";

const git = (...args) =>
	execFileSync("git", args, { encoding: "utf8", maxBuffer: 2_000_000 }).trim();
export function pushObservation(
	{ projectId, repository, branch, sha, before, runUrl },
	runGit = git,
) {
	if (!/^[0-9a-f]{40}$/.test(sha))
		throw new Error("An exact commit is required");
	const base =
		/^[0-9a-f]{40}$/.test(before ?? "") && !/^0+$/.test(before)
			? before
			: `${sha}^`;
	const paths = runGit("diff", "--name-only", base, sha)
		.split("\n")
		.filter(Boolean);
	const message = runGit("show", "-s", "--format=%B", sha);
	// Lets the request tracker find a commit that a multi-commit push carried.
	const commitShas = runGit("rev-list", "--max-count=100", `${base}..${sha}`)
		.split("\n")
		.filter((line) => /^[0-9a-f]{40}$/.test(line));
	const repair = message.match(
		/^Repair-Observation:\s*([0-9a-f-]{36})\s*$/m,
	)?.[1];
	const work = message.match(/^Work-Item:\s*([0-9a-f-]{36})\s*$/m)?.[1];
	const commits = commitShas.map((commitSha) => {
		const body =
			commitSha === sha
				? message
				: runGit("show", "-s", "--format=%B", commitSha);
		const workItemId = body.match(/^Work-Item:\s*([0-9a-f-]{36})\s*$/m)?.[1];
		const revertsSha = body.match(
			/^This reverts commit ([0-9a-f]{40})\.?\s*$/m,
		)?.[1];
		return {
			sha: commitSha,
			...(workItemId ? { workItemId } : {}),
			...(revertsSha ? { revertsSha } : {}),
		};
	});
	return {
		projectId,
		repository,
		branch,
		sha,
		...(/^[0-9a-f]{40}$/.test(before ?? "") && !/^0+$/.test(before)
			? { beforeSha: before }
			: {}),
		kind: "push",
		...(commitShas.length ? { commitShas } : {}),
		...(commits.length ? { commits } : {}),
		surface: "all",
		paths: paths.slice(0, 500),
		commands: "",
		summary: [
			runGit("diff", "--stat", base, sha),
			message,
			paths.length > 500 ? `Paths truncated: ${paths.length}` : "",
		]
			.join("\n")
			.slice(0, 24000),
		evidenceUrl: runUrl,
		...(work ? { workItemId: work } : {}),
		...(repair ? { repairObservationId: repair } : {}),
	};
}
/** Correlation ids of an error response; never its body or raw header text.
 * @param {Response} response
 */
function references(response) {
	const traceId =
		/^00-((?!0{32})[a-f0-9]{32})-(?!0{16})[a-f0-9]{16}-[a-f0-9]{2}$/i
			.exec(response.headers.get("traceparent") ?? "")?.[1]
			?.toLowerCase()
			.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
	const cfRay = response.headers.get("CF-Ray") ?? "";
	// Match worker-kit correlation semantics without logging arbitrary header text.
	const found = [
		traceId ? `traceId=${traceId}` : "",
		/^[a-f0-9]{16}(?:-[a-z]{3})?$/i.test(cfRay) ? `cfRay=${cfRay}` : "",
	]
		.filter(Boolean)
		.join(", ");
	return found ? ` [${found}]` : "";
}
/** Waits before the 2nd and 3rd delivery attempts. */
export const OBSERVER_RETRY_DELAYS_MS = [2_000, 8_000];
/** @param {string} url
 * @param {unknown} payload
 * @param {{env?: Record<string,string|undefined>,fetcher?: (url: URL, init: RequestInit) => Promise<Response>,delays?: number[],sleep?: (ms: number) => Promise<void>}} options
 */
export async function notifyObserver(
	url,
	payload,
	{
		env = process.env,
		fetcher = fetch,
		delays = OBSERVER_RETRY_DELAYS_MS,
		sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
	} = {},
) {
	const target = new URL(url);
	if (target.protocol !== "https:") throw new Error("Observer requires HTTPS");
	const oidc = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
	oidc.searchParams.set("audience", "tedix:repository-observer");
	const tokenResponse = await fetcher(oidc, {
		headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
		redirect: "error",
	});
	if (!tokenResponse.ok)
		throw new Error(`OIDC request failed (${tokenResponse.status})`);
	const { value } = await tokenResponse.json();
	if (typeof value !== "string") throw new Error("OIDC response missing token");
	const deliver = () =>
		fetcher(target, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${value}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(payload),
			redirect: "error",
		});
	// The observer derives the observation id from the event and enqueues the
	// wake with an idempotency key, so resending the same event is safe. Only a
	// server error is retried; a 4xx rejection fails at once.
	let response;
	for (let attempt = 0; ; attempt++) {
		response = await deliver();
		if (response.status < 500 || attempt >= delays.length) break;
		console.log(
			`Observer returned ${response.status}${references(response)}; retrying (${attempt + 2}/${delays.length + 1})`,
		);
		await sleep(delays[attempt]);
	}
	if (!response.ok)
		throw new Error(
			`Observer rejected event (${response.status})${references(response)}`,
		);
	return response.json();
}
/**
 * The observer URL carries the webhook and project ids, and this repository's
 * Actions logs are public. Returns every value the runner must mask.
 * @param {string} url
 */
export function observerSecrets(url) {
	const values = new Set([url.trim()]);
	try {
		const target = new URL(url.trim());
		values.add(target.href);
		values.add(target.pathname);
		for (const segment of target.pathname.split("/"))
			if (segment.length >= 16) values.add(segment);
	} catch {
		// An unparsable value is masked whole; its parts are unknown.
	}
	return [...values].filter(Boolean);
}
/** @param {unknown} error
 * @param {string[]} secrets
 */
export function redactedFailure(error, secrets) {
	let text = error instanceof Error ? error.message : String(error);
	for (const value of [...secrets].sort((a, b) => b.length - a.length))
		text = text.replaceAll(value, "***");
	return text;
}
/** @param {NodeJS.ProcessEnv} env
 * @param {string} url
 */
async function main(env, url) {
	const projectId = new URL(url).pathname.split("/").at(-1);
	const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
	let payload;
	if (env.GITHUB_EVENT_NAME === "schedule") {
		payload = {
			projectId,
			repository: env.GITHUB_REPOSITORY,
			branch: env.GITHUB_REF_NAME,
			sha: env.GITHUB_SHA,
			kind: "release_check",
			summary: "Check published app releases",
			evidenceUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
		};
	} else if (env.GITHUB_EVENT_NAME === "workflow_run") {
		const run = event.workflow_run;
		const jobsOf = async () => {
			const jobs = [];
			for (let page = 1; ; page++) {
				const result = await githubRequest(
					`/repos/${env.GITHUB_REPOSITORY}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
				);
				jobs.push(...result.jobs);
				if (result.jobs.length < 100) break;
			}
			return jobs;
		};
		if (run.path === `.github/workflows/${HOSTED_WORKFLOW}`) {
			// The tested commit is live or nightly, not main's tip: no superseded
			// check. The observation is the repair Work; no commit Work is
			// targeted because a range failure need not belong to its tip commit.
			const jobs = await jobsOf();
			const tested = testedSha(run, jobs);
			payload = hostedObservation({
				projectId,
				repository: env.GITHUB_REPOSITORY,
				run,
				jobs,
				message: tested ? git("show", "-s", "--format=%B", tested) : "",
			});
			if (payload)
				console.log(JSON.stringify(await notifyObserver(url, payload)));
			const result = postDeployResult({
				projectId,
				repository: env.GITHUB_REPOSITORY,
				run,
				jobs,
			});
			if (result)
				console.log(JSON.stringify(await notifyObserver(url, result)));
			if (!result && !payload) console.log("Watch found no tested commit");
			return;
		}
		const tip = await githubRequest(
			`/repos/${env.GITHUB_REPOSITORY}/commits/main`,
		);
		if (tip.sha !== run.head_sha) {
			console.log("Superseded red tip; no new incident");
			return;
		}
		payload = ciObservation({
			projectId,
			repository: env.GITHUB_REPOSITORY,
			run,
			jobs: await jobsOf(),
		});
		const message = git("show", "-s", "--format=%B", run.head_sha);
		const work = message.match(/^Work-Item:\s*([0-9a-f-]{36})\s*$/m)?.[1];
		if (work) payload.workItemId = work;
		payload.summary =
			`${payload.summary}\nPushing lane Work: ${work ?? "not recorded"}\n${message}`.slice(
				0,
				24000,
			);
	} else {
		payload = pushObservation({
			projectId,
			repository: env.GITHUB_REPOSITORY,
			branch: env.GITHUB_REF_NAME,
			sha: env.GITHUB_SHA,
			before: event.before,
			runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
		});
	}
	const receipt = await notifyObserver(url, payload);
	console.log(JSON.stringify(receipt));
}
if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const url = (process.env.TEDIX_OBSERVER_URL ?? "").trim();
	const secrets = observerSecrets(url);
	// Mask before any other output so no later line can print the coordinates.
	for (const value of secrets) console.log(`::add-mask::${value}`);
	if (!url) {
		console.log(
			"::notice::TEDIX_OBSERVER_URL secret is not configured; nothing reported",
		);
	} else {
		try {
			await main(process.env, url);
		} catch (error) {
			// Never print a stack or a URL error's `input`: only a redacted message.
			console.log(`::error::${redactedFailure(error, secrets)}`);
			process.exitCode = 1;
		}
	}
}

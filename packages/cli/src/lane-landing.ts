import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import { githubRepository } from "./lane-result";
import type { LaneResultDeclaration } from "./lane-result-schema";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
	ghApiBytes,
	readCertifiedShipPlan,
	ShipPlanLagSchema,
	shipReceiptsRepository,
	ShipRunSchema,
	shipWorkflowId,
} from "./ship-plan";
import { laneChildEnv } from "./lane-child-env";
import { runDependencySeedJob } from "./lane-dependency-seed-job";
import { tedixConfigDir } from "./lane-retention-config";
import { unpushedLaneCommits } from "./lane-unpushed";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import {
	pushTicketRefusal,
	pushTicketState,
	readPushTicket,
} from "../../../scripts/dev/push-ticket";
import { readWorkspaceCredentials } from "./credential-store";
import { resolveCliSelectors } from "./organization-target";
import { parseOptions } from "./options";
import { resolveCliApiUrl } from "./workspace-resolver";
import { laneCheckoutInterrupted, gitOutput, gitSucceeds } from "./lane-git";
import { fetchOriginMain } from "./lane-source-refresh";

export const MAX_PUSH_CONFLICT_FOLLOW_UPS = 2;

/** Read only tickets owned by this run. Git ancestry is still checked separately. */
export async function inspectLanePush(
	repo: string,
	workItemId: string,
	session: string,
) {
	const owned = await laneTicket(repo, workItemId, session);
	if (!owned) return;
	const { common, id, ticket } = owned;
	const state = pushTicketState(ticket);
	return {
		id,
		state,
		refusal:
			state === "failed" || state === "interrupted"
				? pushTicketRefusal(common, ticket)
				: undefined,
	};
}

/**
 * Withdraws this run's push from the queue while it still waits there.
 * Called when the dispatcher stops a run: its Attempt can no longer
 * authorize the push, and on 15 Dec 2026 ~40 of 61 queued pushes were such
 * leftovers, each costing every train a retry window. A worker that holds
 * the lock or rides the running train is left alone; the gate refuses it.
 * Returns the withdrawn ticket ID.
 */
export async function withdrawLanePush(
	repo: string,
	workItemId: string,
	session: string,
): Promise<string | undefined> {
	const owned = await laneTicket(repo, workItemId, session);
	if (!owned || pushTicketState(owned.ticket) !== "pending") return;
	const { common, id } = owned;
	if (!existsSync(join(common, "push-queue", id))) return;
	let holder: unknown;
	try {
		holder = JSON.parse(readFileSync(join(common, "push-queue.lock"), "utf8"));
	} catch {}
	const pid = Number(id.split("-")[1]);
	if (
		isRecord(holder) &&
		(holder.pid === pid ||
			(Array.isArray(holder.lanes) && holder.lanes.includes(id)))
	)
		return;
	// The ID names a PID; never signal a process that reused it.
	const command = await promisify(execFile)("ps", [
		"-o",
		"command=",
		"-p",
		`${pid}`,
	])
		.then(({ stdout }) => stdout)
		.catch(() => "");
	if (!command.includes("scripts/dev/push-queue.ts")) return;
	process.kill(pid, "SIGUSR2");
	return id;
}

async function laneTicket(repo: string, workItemId: string, session: string) {
	if (!existsSync(join(repo, ".git"))) return;
	const [common, pointer] = (
		await gitOutput(repo, [
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
			"--git-path",
			"tedix-push-ticket",
		])
	).split("\n");
	if (!common || !pointer) return;
	let id: string;
	try {
		id = readFileSync(pointer, "utf8").trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const ticket = readPushTicket(common, id);
	if (
		!ticket ||
		ticket.dryRun ||
		ticket.work !== workItemId ||
		ticket.session !== session
	)
		return;
	return { common, id, ticket };
}

/** The single-sentence refusal printed by the push queue and train. */
export function isPushConflict(
	result: LaneResultDeclaration | undefined,
): boolean {
	return (
		result?.outcome === "incomplete" &&
		result.remaining
			.trimStart()
			.startsWith(
				"Push refused: this change conflicts with origin/main or with a change published just before it;",
			)
	);
}

const FullSha = z.string().regex(/^[0-9a-f]{40}$/);
export const DeploymentSchema = z.object({ url: z.url(), sha: FullSha });

/**
 * How a run lands its change, for the brief. On 15 Nov 2026 runs on two tasks
 * waited three times each on whole-workspace test suites that never finished,
 * and their finished commits never reached main.
 */
export function laneLandingBrief(repo: string): string {
	let push = "push your commits to origin main";
	let queueHelp = "";
	try {
		const scripts: unknown = JSON.parse(
			readFileSync(join(repo, "package.json"), "utf8"),
		).scripts;
		if (isRecord(scripts) && typeof scripts.push === "string")
			push = `run \`${existsSync(join(repo, "bun.lock")) ? "bun" : "npm"} run push\`, which runs the pre-push checks and puts your commits on main`;
		if (existsSync(join(repo, "scripts/dev/push-ticket.ts")))
			queueHelp =
				" Use `bun run push --detach` when you cannot wait for the queue, and `bun run push --status <ticket-id>` to check its result. If the ticket is still pending, end with outcome=incomplete and name the ticket as waiting for landing; the dispatcher will keep the Attempt open.";
	} catch {}
	return `To land a change in this repository: run the type-check and the focused tests of what you changed, then ${push}.${queueHelp} Do not run a whole workspace's or the whole repository's test suite locally unless this task asks for it. Run the type-check, tests and push in the foreground; never end a turn while a background command or monitor you started is still running, because the run settles when your turn ends. The push can wait in a queue for tens of minutes: keep the turn open until it prints that it pushed or why it was refused, because your Attempt and its credential end with the turn and a push still queued then is refused at Work authorization. If your command times out, the push keeps its place in the queue; follow the log it named until it finishes. If the push is refused, do not wait and do not keep retrying: copy its one-sentence reason into a comment on this Work and end the turn. The dispatcher can send a follow-up for a push conflict. If your commits are not on origin/main, end with outcome=incomplete and that sentence as remaining. If the change is on main and only a later check is open, end with outcome=landed_unverified. If the work was already on origin/main before you started, change nothing and name those commits in existingCommits: if they are already deployed (or no deploy is owed) and you verified the live outcome with Attempt evidence (\`work submit-evidence <id> --claim-key verification --evidence-kind test_report --evidence <uri>\` cited in evidenceRefs), end with outcome=completed and existingCommits; otherwise end with outcome=landed_unverified, existingCommits and unverified. If the accepted result instead lands in another repository under the same GitHub owner, add repositoryProof with repository and commitSha. Include runId and workflowName if known. Settlement verifies target-main ancestry and the latest run of the successful workflow.\n`;
}

/**
 * The commit-trailer contract in every lane brief. The pre-push secret scan
 * refuses a commit whose Work-Item and Agent-Session are not together in its
 * last paragraph, or that names two Work Items, so lanes that committed with
 * one `-m` per trailer could never push their finished fix.
 */
export function laneCommitTrailers(itemId: string, session: string): string {
	return `End every commit message with one trailer paragraph, with no blank line inside it and exactly one Work-Item:\nWork-Item: ${itemId}\nAgent-Session: ${session}\nCo-Authored-By lines may follow in the same paragraph. Do not pass one -m per trailer (that separates them); write the message to a file and use git commit -F, or use git commit --trailer.\n`;
}

export class LaneCommitFetchError extends Error {}

export async function landedLaneCommits(
	repo: string,
	base: string,
	finalMessage: string,
	deps: {
		fetch: (repo: string) => void | Promise<void>;
		sleep: (ms: number) => Promise<void>;
	} = {
		fetch: async (repo) => {
			await fetchOriginMain(repo, ["--no-tags"]);
		},
		sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
	},
	attribution?: {
		workItemId: string;
		verifySession?: (
			session: string,
			commitSha: string,
			committedAt: number,
		) => Promise<boolean>;
	},
): Promise<string[]> {
	const candidates = new Set([
		...(finalMessage.match(/\b[0-9a-f]{40}\b/gi) ?? []).map((sha) =>
			sha.toLowerCase(),
		),
		...(await gitOutput(repo, ["rev-list", `${base}..HEAD`]))
			.split("\n")
			.filter(Boolean),
	]);
	if (!candidates.size) return [];
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await deps.fetch(repo);
			break;
		} catch (error) {
			if (attempt === 2) throw new LaneCommitFetchError(String(error));
			await deps.sleep(1000 * 2 ** attempt);
		}
	}
	const isAncestor = (sha: string, of: string) =>
		gitSucceeds(repo, ["merge-base", "--is-ancestor", sha, of]);
	const landed: string[] = [];
	const historical: Array<{
		sha: string;
		session: string;
		committedAt: number;
	}> = [];
	for (const sha of candidates) {
		if (!(await isAncestor(sha, "refs/remotes/origin/main"))) continue;
		if (!attribution) {
			if (!(await isAncestor(sha, base))) landed.push(sha);
			continue;
		}
		const [committed, ...trailers] = (
			await gitOutput(repo, [
				"show",
				"-s",
				"--format=%cI%n%(trailers:only,unfold)",
				sha,
			])
		).split("\n");
		const work = trailers.filter((line) => /^Work-Item:/i.test(line));
		// Rebasing adds upstream commits to base..HEAD, not to this Work.
		if (work.length !== 1 || work[0] !== `Work-Item: ${attribution.workItemId}`)
			continue;
		if (!(await isAncestor(sha, base))) {
			landed.push(sha);
			continue;
		}
		// Historical proof must retain its original Work and executor custody.
		if (!attribution.verifySession) continue;
		const sessions = trailers.filter((line) => /^Agent-Session:/i.test(line));
		if (sessions.length !== 1) continue;
		const session = sessions[0]!.slice("Agent-Session:".length).trim();
		const committedAt = Date.parse(committed!);
		if (session) historical.push({ sha, session, committedAt });
	}
	if (!attribution?.verifySession) return landed;
	// Finish reading the checkout before yielding to a remote custody check. A
	// timed-out caller may remove the checkout while that check is in flight.
	for (const candidate of historical)
		if (
			await attribution.verifySession(
				candidate.session,
				candidate.sha,
				candidate.committedAt,
			)
		)
			landed.push(candidate.sha);
	return landed;
}

/** A trailer proves something landed, not that this Attempt completed the outcome. */
export async function mainWorkCommits(
	repo: string,
	workItemId: string,
	base: string,
): Promise<string[]> {
	try {
		await fetchOriginMain(repo, ["--no-tags"]);
		const candidates = (
			await gitOutput(repo, [
				"log",
				"refs/remotes/origin/main",
				"--not",
				base,
				"--format=%H",
				"--fixed-strings",
				`--grep=Work-Item: ${workItemId}`,
			])
		)
			.split("\n")
			.filter(Boolean);
		const landed: string[] = [];
		for (const sha of candidates) {
			const trailers = (
				await gitOutput(repo, [
					"show",
					"-s",
					"--format=%(trailers:only,unfold)",
					sha,
				])
			)
				.split("\n")
				.filter((line) => /^Work-Item:/i.test(line));
			if (trailers.length === 1 && trailers[0] === `Work-Item: ${workItemId}`)
				landed.push(sha);
		}
		return landed;
	} catch (error) {
		throw new LaneCommitFetchError(String(error));
	}
}

export async function mainLaneCommits(
	repo: string,
	commits: string[],
): Promise<string[]> {
	if (!commits.length) return [];
	try {
		await fetchOriginMain(repo, ["--no-tags"]);
		const landed: string[] = [];
		for (const sha of commits) {
			if (!(await gitSucceeds(repo, ["cat-file", "-e", `${sha}^{commit}`])))
				throw new Error(
					`Commit ${sha} is missing from the product checkout after fetching origin/main`,
				);
			if (
				await gitSucceeds(repo, [
					"merge-base",
					"--is-ancestor",
					sha,
					"refs/remotes/origin/main",
				])
			)
				landed.push(sha);
		}
		return landed;
	} catch (error) {
		throw new LaneCommitFetchError(String(error));
	}
}

const ghApiJson = async (path: string): Promise<unknown> =>
	JSON.parse(
		(
			await promisify(execFile)("gh", ["api", path], {
				encoding: "utf8",
				timeout: 30_000,
				maxBuffer: 16 * 1024 * 1024,
			})
		).stdout,
	);

const CompareSchema = z.object({
	status: z.enum(["ahead", "identical", "behind", "diverged"]),
});

async function assertOnTargetMain(
	api: (path: string) => Promise<unknown>,
	target: string,
	ancestor: string,
	descendant: string,
) {
	const { status } = CompareSchema.parse(
		await api(`repos/${target}/compare/${ancestor}...${descendant}`),
	);
	if (status !== "ahead" && status !== "identical")
		throw new Error(`${ancestor} is not on ${target} main`);
}

/**
 * Deploy proof for a repository whose changes ship through Ship workflow
 * runs instead of a deployed service's health revision: the commits must be
 * on its main and inside the head of its latest successful main Ship run.
 */
async function shipDeployments(
	target: string,
	commits: string[],
	workflowId: number,
	api: (path: string) => Promise<unknown>,
): Promise<z.infer<typeof DeploymentSchema>[]> {
	const main = z
		.object({ object: z.object({ sha: FullSha }) })
		.parse(await api(`repos/${target}/git/ref/heads/main`)).object.sha;
	for (const commit of commits)
		await assertOnTargetMain(api, target, commit, main);
	const { workflow_runs } = z
		.object({ workflow_runs: z.array(ShipRunSchema) })
		.parse(
			await api(
				`repos/${target}/actions/workflows/${workflowId}/runs?branch=main&status=success&per_page=1`,
			),
		);
	const run = workflow_runs[0];
	if (
		!run ||
		run.status !== "completed" ||
		run.conclusion !== "success" ||
		run.head_branch !== "main"
	)
		throw new Error(`${target} has no successful Ship run on main`);
	await assertOnTargetMain(api, target, run.head_sha, main);
	for (const commit of commits)
		await assertOnTargetMain(api, target, commit, run.head_sha);
	return [
		{
			url: `https://github.com/${target}/actions/runs/${run.id}`,
			sha: run.head_sha,
		},
	];
}

/** The GitHub owner/name of the checkout's origin, when it has one. */
export async function checkoutRepository(
	repo: string,
): Promise<string | undefined> {
	try {
		return githubRepository(
			await gitOutput(repo, ["config", "--get", "remote.origin.url"]),
		);
	} catch {
		return undefined;
	}
}

const deployedApps = {
	api: "apps/api",
	os: "apps/os",
	builder: "apps/cms",
	mcp: "apps/mcp",
	tedi: "apps/tedi-runtime",
	cms: "apps/cms",
	desktop: "apps/desktop",
	cli: "packages/cli",
} as const;

type DeployedApp = keyof typeof deployedApps;

const shipSurfaceNames: Partial<Record<DeployedApp, string>> = {
	api: "api",
	os: "os",
	builder: "cms",
	mcp: "mcp",
	tedi: "tedi-runtime",
	cms: "cms-runtime",
};

// Released apps (desktop, cli) owe a new publication only for changes to
// their own source. Shared packages and root dependency markers adopt into
// the next release instead, and Ship's certified plan names only Worker
// surfaces, so an inferred release target could never be exempted.
const releaseSurfaces = new Set(
	(Object.keys(deployedApps) as DeployedApp[]).filter(
		(service) => !shipSurfaceNames[service],
	),
);

async function isSurfaceCertifiedNotOwed(
	repo: string,
	planHead: string,
	lag: z.infer<typeof ShipPlanLagSchema>,
	liveSha: string,
): Promise<boolean> {
	if (
		lag.unreadable != null ||
		lag.commitsBehind !== 0 ||
		(lag.contractsBehind?.length ?? 0) > 0 ||
		(lag.owed?.length ?? 0) > 0
	)
		return false;
	const baseline = FullSha.safeParse(lag.deployedSha);
	if (!baseline.success) return false;
	if (
		!(await gitSucceeds(repo, [
			"cat-file",
			"-e",
			`${baseline.data}^{commit}`,
		])) ||
		!(await gitSucceeds(repo, [
			"merge-base",
			"--is-ancestor",
			baseline.data,
			"refs/remotes/origin/main",
		])) ||
		!(await gitSucceeds(repo, [
			"merge-base",
			"--is-ancestor",
			baseline.data,
			planHead,
		])) ||
		!(await gitSucceeds(repo, [
			"merge-base",
			"--is-ancestor",
			liveSha,
			"refs/remotes/origin/main",
		])) ||
		!(await gitSucceeds(repo, [
			"merge-base",
			"--is-ancestor",
			baseline.data,
			liveSha,
		]))
	)
		return false;
	return true;
}

function planOwesCommits(
	lag: z.infer<typeof ShipPlanLagSchema>,
	commits: string[],
): boolean {
	if (lag.unreadable != null) return true;
	if ((lag.contractsBehind?.length ?? 0) > 0) return true;
	if (lag.owed?.some((item) => commits.includes(item.sha))) return true;
	if (
		typeof lag.commitsBehind === "number" &&
		lag.commitsBehind > 0 &&
		(!lag.owed || lag.owed.length < lag.commitsBehind)
	)
		return true;
	return false;
}

function serviceProbePath(service: DeployedApp): string {
	return service === "desktop"
		? "/desktop/latest.json"
		: service === "cli"
			? "/latest.json"
			: service === "cms"
				? "/health/"
				: "/health";
}

function deploymentPaths(repo: string): Map<string, Set<string>> {
	const manifests = new Map<string, { path: string; dependencies: string[] }>();
	for (const parent of ["apps", "packages"]) {
		if (!existsSync(join(repo, parent))) continue;
		for (const entry of readdirSync(join(repo, parent))) {
			const path = `${parent}/${entry}`;
			const file = join(repo, path, "package.json");
			if (!existsSync(file)) continue;
			const manifest = JSON.parse(readFileSync(file, "utf8"));
			manifests.set(manifest.name, {
				path,
				dependencies: Object.keys({
					...manifest.dependencies,
					...manifest.devDependencies,
				}),
			});
		}
	}
	return new Map(
		Object.entries(deployedApps).map(([service, app]) => {
			const paths = new Set([`${app}/`]);
			const visited = new Set<string>();
			const visit = (name: string) => {
				if (visited.has(name)) return;
				visited.add(name);
				const manifest = manifests.get(name);
				if (!manifest) return;
				const path = `${manifest.path}/`;
				paths.add(path);
				for (const dependency of manifest.dependencies) visit(dependency);
			};
			for (const [name, manifest] of manifests)
				if (manifest.path === app) visit(name);
			return [service, paths];
		}),
	);
}

export async function landedDeployments(
	repo: string,
	commits: string[],
	repository: string | undefined,
	scope: string[],
	readHealth: (url: string, options: RequestInit) => Promise<Response> = fetch,
	api: (path: string) => Promise<unknown> = ghApiJson,
	readApiBytes: (path: string) => Promise<Uint8Array> = ghApiBytes,
): Promise<z.infer<typeof DeploymentSchema>[]> {
	// Commits named for another repository under the same GitHub owner are
	// proven there: target-main ancestry plus its latest successful Ship run,
	// never the product checkout or the product health revision.
	const source = await checkoutRepository(repo);
	if (repository && repository !== source) {
		if (!source)
			throw new Error("Repository proof requires the checkout's GitHub origin");
		if (
			repository.split("/")[0]!.toLowerCase() !==
			source.split("/")[0]!.toLowerCase()
		)
			throw new Error("Repository proof must target an allowed GitHub owner");
		const workflowId = await shipWorkflowId(repository, api);
		if (workflowId === undefined)
			throw new Error(`${repository} has no Ship workflow`);
		return shipDeployments(repository, commits, workflowId, api);
	}
	if ((await mainLaneCommits(repo, commits)).length !== commits.length)
		throw new Error("A commit is no longer on origin/main");
	const targets = new Map<
		string,
		{ services: DeployedApp[]; commits: string[] }
	>(
		process.env.TEDIX_LANE_VERIFY_HEALTH_URLS?.split(/\s+/)
			.filter(Boolean)
			.map((url) => [url, { services: [], commits }]),
	);
	let bases: Record<DeployedApp, string> | undefined;
	if (!targets.size) {
		const { options } = parseOptions(scope);
		// Dispatcher owner calls use the workspace login and strip agent credentials.
		const workspaceUrl = options.urlExplicit
			? undefined
			: readWorkspaceCredentials(resolveCliSelectors(options).workspace)
					?.mcpUrl;
		bases = {
			api: resolveCliApiUrl(),
			os: process.env.TEDIX_OS_URL || "https://os.tedix.dev",
			builder: process.env.TEDIX_BUILDER_URL || "https://builder.tedix.dev",
			mcp: workspaceUrl ?? options.url,
			tedi: "https://tedi.tedix.dev",
			cms: "https://tedix.dev",
			desktop: "https://downloads.tedix.dev",
			cli: "https://downloads.tedix.dev",
		};
		const paths = deploymentPaths(repo);
		for (const commit of commits) {
			const changed = (
				await gitOutput(repo, [
					"diff-tree",
					"--root",
					"--first-parent",
					"-m",
					"--no-commit-id",
					"--name-only",
					"-r",
					"--no-renames",
					"-z",
					commit,
				])
			)
				.split("\0")
				.filter(Boolean);
			for (const service of Object.keys(deployedApps) as DeployedApp[]) {
				const released = releaseSurfaces.has(service);
				if (
					!changed.some(
						(path) =>
							(!released &&
								([
									"package.json",
									"bun.lock",
									"bun.lockb",
									"bunfig.toml",
								].includes(path) ||
									path.startsWith("patches/"))) ||
							(released
								? path.startsWith(`${deployedApps[service]}/`)
								: [...paths.get(service)!].some((prefix) =>
										path.startsWith(prefix),
									)),
					)
				)
					continue;
				const url = new URL(serviceProbePath(service), bases[service]).href;
				const existing = targets.get(url);
				if (existing) {
					if (!existing.services.includes(service))
						existing.services.push(service);
					if (!existing.commits.includes(commit)) existing.commits.push(commit);
				} else {
					targets.set(url, { services: [service], commits: [commit] });
				}
			}
		}
		if (!targets.size && source) {
			const workflowId = await shipWorkflowId(source, api);
			if (workflowId !== undefined)
				return shipDeployments(source, commits, workflowId, api);
		}
	}
	const checkTarget = async (
		url: string,
		services: DeployedApp[],
		serviceCommits: string[],
	): Promise<
		| { ok: true; url: string; services: DeployedApp[]; sha: string }
		| {
				ok: false;
				url: string;
				services: DeployedApp[];
				sha: string;
				commits: string[];
				error: Error;
		  }
	> => {
		const response = await readHealth(url, {
			cache: "no-store",
			redirect: "error",
			signal: AbortSignal.timeout(5_000),
		});
		const body: unknown = response.ok ? await response.json() : null;
		const field = new URL(url).pathname.endsWith("/latest.json")
			? "sourceSha"
			: "deployedSha";
		const sha = FullSha.safeParse(isRecord(body) ? body[field] : undefined);
		if (!sha.success) throw new Error(`${url} did not report a full ${field}`);
		if (!(await gitSucceeds(repo, ["cat-file", "-e", `${sha.data}^{commit}`])))
			throw new Error(
				`${url} reports deployed commit ${sha.data}, which is missing from the product checkout after fetching origin/main`,
			);
		for (const commit of serviceCommits) {
			const contains = await gitSucceeds(repo, [
				"merge-base",
				"--is-ancestor",
				commit,
				sha.data,
			]);
			if (!contains)
				return {
					ok: false,
					url,
					services,
					sha: sha.data,
					commits: serviceCommits,
					error: new Error(
						`${url} reports ${sha.data}, which does not prove deployment of ${commit}`,
					),
				};
		}
		return { ok: true, url, services, sha: sha.data };
	};
	// A selected product target must prove its own deployment or publication.
	// Ship is only an alternative above, when no product target was selected,
	// or below when a certified Ship plan proves an inferred Worker surface
	// did not owe a deploy for these commits.
	const checked = await Promise.all(
		[...targets].map(([url, target]) =>
			checkTarget(url, target.services, target.commits),
		),
	);
	const passed = checked.filter((item) => item.ok);
	const lagging = checked.filter((item) => !item.ok);
	if (!lagging.length) return passed.map(({ url, sha }) => ({ url, sha }));

	const shipRepo = shipReceiptsRepository(source);
	if (
		!shipRepo ||
		!bases ||
		lagging.some(
			(item) =>
				item.services.length === 0 ||
				item.services.some((service) => !shipSurfaceNames[service]),
		)
	)
		throw lagging[0]!.error;

	const laggingCommits = [...new Set(lagging.flatMap((item) => item.commits))];
	const receipt = await readCertifiedShipPlan(
		repo,
		shipRepo,
		laggingCommits,
		api,
		readApiBytes,
	);
	if ("reason" in receipt)
		throw new Error(
			`${lagging[0]!.error.message} (certified Ship receipt inconclusive: ${receipt.reason})`,
		);

	for (const item of lagging) {
		for (const service of item.services) {
			const surfaceName = shipSurfaceNames[service];
			if (!surfaceName) throw item.error;
			const matches = receipt.plan.lags.filter(
				(lag) => lag.surface === surfaceName,
			);
			if (matches.length !== 1)
				throw new Error(
					`${item.error.message} (certified Ship plan missing surface ${surfaceName})`,
				);
			const skipped = await isSurfaceCertifiedNotOwed(
				repo,
				receipt.plan.head,
				matches[0]!,
				item.sha,
			);
			if (!skipped) throw item.error;
		}
	}

	// Ensure no other Ship-managed surface that Ship marked as owed for these
	// commits was missed by package-dependency inference.
	const checkedServices = new Set(checked.flatMap((item) => item.services));
	const extraDeployments: z.infer<typeof DeploymentSchema>[] = [];
	for (const service of Object.keys(deployedApps) as DeployedApp[]) {
		if (checkedServices.has(service)) continue;
		const surfaceName = shipSurfaceNames[service];
		if (!surfaceName) continue;
		const matches = receipt.plan.lags.filter(
			(lag) => lag.surface === surfaceName,
		);
		if (matches.length !== 1 || !planOwesCommits(matches[0]!, commits))
			continue;
		const url = new URL(serviceProbePath(service), bases[service]).href;
		const extra = await checkTarget(url, [service], commits);
		if (!extra.ok) throw extra.error;
		extraDeployments.push({ url: extra.url, sha: extra.sha });
	}

	const verified = [
		...passed.map(({ url, sha }) => ({ url, sha })),
		...extraDeployments,
	];
	return verified.length
		? verified
		: [{ url: receipt.runUrl, sha: receipt.plan.head }];
}

/**
 * Checks a result that says it changed nothing because earlier commits
 * already meet the outcome. Returns why the claim is not proven, or nothing
 * when every cited commit is on origin/main and the checkout holds no change
 * of its own. The session's text is never the proof.
 */
export async function existingLaneCommits(
	repo: string,
	cited: string[],
): Promise<string | undefined> {
	try {
		await fetchOriginMain(repo, ["--no-tags"]);
	} catch (error) {
		throw new LaneCommitFetchError(String(error));
	}
	for (const sha of cited)
		if (
			!(await gitSucceeds(repo, [
				"merge-base",
				"--is-ancestor",
				`${sha}^{commit}`,
				"refs/remotes/origin/main",
			]))
		)
			return `${sha.slice(0, 12)} is not on origin/main`;
	const unpushed = await unpushedLaneCommits(repo);
	if (unpushed.length)
		return `the checkout has ${unpushed.length} commit${unpushed.length === 1 ? " that is" : "s that are"} not on origin/main`;
	if (await gitOutput(repo, ["status", "--porcelain", "--untracked-files=no"]))
		return "the checkout has uncommitted changes to tracked files";
}
export async function installLaneDependencies(repo: string) {
	// A repository without a Bun lockfile has nothing this step can install.
	if (
		!existsSync(join(repo, "bun.lock")) &&
		!existsSync(join(repo, "bun.lockb"))
	)
		return;
	const configDir = tedixConfigDir(process.env);
	try {
		await runDependencySeedJob("restore", repo, configDir);
	} catch {}
	await promisify(execFile)("bun", ["install", "--frozen-lockfile"], {
		cwd: repo,
		env: laneChildEnv(),
		timeout: 300_000,
		maxBuffer: 10 * 1024 * 1024,
	});
	try {
		await runDependencySeedJob("save", repo, configDir);
	} catch {}
}

export async function canPushRetainedLane(
	repo: string,
	workItemId: string,
	session: string,
) {
	if (!existsSync(join(repo, ".git")) || !existsSync(join(repo, "bun.lock")))
		return false;
	if (
		(await gitOutput(repo, ["status", "--porcelain"])) ||
		(await laneCheckoutInterrupted(repo))
	)
		return false;
	const commits = await unpushedLaneCommits(repo);
	for (const [index, sha] of commits.entries()) {
		const trailers = (
			await gitOutput(repo, [
				"show",
				"-s",
				"--format=%(trailers:only,unfold)",
				sha,
			])
		).split("\n");
		const work = trailers.filter((line) => /^Work-Item:/i.test(line));
		if (work.length !== 1 || work[0] !== `Work-Item: ${workItemId}`)
			return false;
		// The queue identifies its ticket by the tip's session trailer.
		if (index === 0) {
			const agents = trailers.filter((line) => /^Agent-Session:/i.test(line));
			if (agents.length !== 1 || agents[0] !== `Agent-Session: ${session}`)
				return false;
		}
	}
	return commits.length > 0;
}

export async function pushRetainedLane(repo: string, env: NodeJS.ProcessEnv) {
	try {
		await promisify(execFile)("bun", ["run", "push", "--detach"], {
			cwd: repo,
			env: detachedGitEnv(env),
			maxBuffer: 16 * 1024 * 1024,
		});
	} catch (error) {
		const { stdout, stderr } = error as { stdout?: string; stderr?: string };
		return (
			`${stdout ?? ""}\n${stderr ?? ""}`
				.split("\n")
				.find((line) => line.startsWith("Push refused:"))
				?.slice(0, 400) || "The runner's push command failed."
		);
	}
}

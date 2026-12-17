import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readWorkspaceCredentials } from "./credential-store";
import { resolveCliSelectors } from "./organization-target";
import { parseOptions } from "./options";
import { resolveCliApiUrl } from "./workspace-resolver";
import { gitOutput, gitSucceeds } from "./lane-git";
import { checkoutRepository, mainLaneCommits } from "./lane-landing";
import {
	ghApiBytes,
	readCertifiedShipPlan,
	ShipPlanLagSchema,
	shipReceiptsRepository,
	ShipRunSchema,
	shipWorkflowId,
} from "./ship-plan";

const FullSha = z.string().regex(/^[0-9a-f]{40}$/);
export const DeploymentSchema = z.object({ url: z.url(), sha: FullSha });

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
